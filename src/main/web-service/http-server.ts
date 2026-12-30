import { HostedBrowsers, browserReconnectMs } from './hosted-browser'
import type { ManagedPreviewResource } from '../../shared/preview-resources'
import { assertResearchVideoPlayerSize } from '@aipoch/research-film/contracts'
import { compactResearchFilmHtml } from '../research-video/shareable-html'
import { projectSessionEventPayload } from '../session-event-payload'
import { RUNTIME_PAYLOAD_CAPABILITY } from '../../shared/runtime-payload-transfer'
import { isProviderSetupAction } from '../../shared/bootstrap'
import { runtimePayloadTransfers } from '../runtime-payload-transfers'
import { execFile } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { constants, createReadStream } from 'node:fs'
import { open, readFile, stat } from 'node:fs/promises'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { extname, isAbsolute, resolve, sep } from 'node:path'
import { Readable } from 'node:stream'
import type { Duplex } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { ReadableStream as NodeReadableStream } from 'node:stream/web'
import { promisify } from 'node:util'
import { gzip } from 'node:zlib'
import { parseRpcJson, stringifyRpcJson } from '../rpc-json'
import { createPackedWebAssetReader } from './packed-web-assets'
import type {
  ExternalWebAccess,
  ExternalWebAccessAuthorization,
  ExternalWebSocketAccess
} from './external-access-contract'
export type {
  ExternalWebAccess,
  ExternalWebAccessAuthorization,
  ExternalWebAccessDecision,
  ExternalWebSocketAccess
} from './external-access-contract'

import { WebSocket, WebSocketServer } from 'ws'
import { z } from 'zod'

import {
  createLogger,
  diagnosticErrorFields,
  currentDiagnosticCorrelation,
  runWithDiagnosticCorrelation
} from '@aipoch/diagnostics/node'
import {
  ApplicationCommandError,
  toApplicationCommandErrorEnvelope
} from '../../shared/application-command-contract'
import { RENDERER_CONTRACT_CATALOG } from '../../shared/renderer-contract-catalog'
import type {
  UpdateProjectSessionDefaultsRequest,
  UpdateSessionConfigurationRequest
} from '../../shared/session-configuration'
import { PACKAGE_MAX_BYTES } from '../../shared/session-package'
import { PlanCommandError } from '../../shared/session-plan/contract'
import type {
  TaskInteractionScope,
  TaskPermissionResponse,
  TaskQuestionResponse
} from '../../shared/task-interaction'
import type {
  CreateTaskProjectRequest,
  StartTaskRunRequest,
  TaskPlanResponseRequest,
  UpdateTaskAgentRoutingRequest,
  UpdateTaskProjectRequest
} from '../../shared/task-api'
import type { ListProjectFilesRequest, ReadProjectFileRequest } from '../../shared/project-files'
import type { SwitchSessionBranchRequest } from '../tasks/session-branch'
import { TASK_EVENT_STREAM_PROTOCOL_VERSION } from '../../shared/task-api'
import type { WebRpcErrorCode } from '../../shared/web-rpc-contract'
import {
  isWebRpcChannel,
  WEB_EVENT_STREAM_PROTOCOL_VERSION,
  WEB_RPC_CAPABILITIES,
  WEB_RPC_PROTOCOL_VERSION,
  webRpcRequestSchema
} from '../../shared/web-rpc-contract'
import { createApplicationCommandClient } from '../application-command-client'
import type { ApplicationCommandComposition } from '../application-command-composition-contract'
import type { ApplicationEventSource } from '../application-events'
import {
  createTaskCallerContext,
  createWebCallerContext,
  canRelayTaskInteraction,
  type CallerContext
} from '../caller-context'
import { createWebSocketFrameBudget, createWebSocketFrameSender } from '../websocket-frame-sender'
import type { PermissionApprovalPresence } from '../permission-approval-presence'
import {
  projectPublicTaskEvents,
  projectPublicTaskProgressEvent,
  projectWebRendererEvent
} from './application-event-projections'
import {
  authenticateRequest,
  persistAuthCookie,
  persistBrowserSession,
  persistBuiltinBrowserSession,
  hasBrowserSession,
  isLoopbackHost,
  isAllowedOrigin
} from './auth'
import { InternalWebEventStream, serializeWebEventPayload } from './internal-web-event-stream'
import { DICTATION_BUSY, DICTATION_TIMEOUT, isDictationChannel } from '../../shared/local-models'
import { PublicTaskEventStream } from './public-task-event-stream'
import { TaskApiError, type HeadlessTaskApi } from './task-api'

const MAX_RPC_BODY_BYTES = 64 * 1024 * 1024
const BUILTIN_BROWSER_LOGIN_TTL_MS = 60_000
const MAX_PENDING_BUILTIN_BROWSER_LOGINS = 64
const MAX_BUILTIN_BROWSER_TARGET_BYTES = 8 * 1024
// Preserve one maximum-size request per logical client while leaving the same amount of capacity
// for other authenticated clients. Browser uploads use much smaller 8 MiB chunks in normal use.
const MAX_CLIENT_IN_FLIGHT_RPC_BODY_BYTES = 64 * 1024 * 1024
const MAX_SERVER_IN_FLIGHT_RPC_BODY_BYTES = 128 * 1024 * 1024
const MAX_WEB_RPC_RESPONSE_BYTES = 16 * 1024 * 1024
const MIN_GZIP_BYTES = 1_024
const INTERNAL_SERVER_ERROR_MESSAGE = 'Internal server error'
const DEFAULT_EVENT_HEARTBEAT_INTERVAL_MS = 10_000
const MAX_WEB_EVENT_FRAME_BYTES = 16 * 1024 * 1024 + 64 * 1024
const MAX_WEBSOCKET_INBOUND_BYTES = 1_024
const TASK_IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1_000
const MAX_TASK_IDEMPOTENCY_ENTRIES = 1_024
const MAX_TASK_IDEMPOTENCY_BYTES = 64 * 1024 * 1024
const MAX_TASK_IDEMPOTENCY_ENTRIES_PER_PRINCIPAL = 128
const MAX_TASK_IDEMPOTENCY_BYTES_PER_PRINCIPAL = 8 * 1024 * 1024
const MIN_TASK_IDEMPOTENCY_ENTRY_BYTES = 16 * 1024
const MAX_IDEMPOTENCY_KEY_LENGTH = 255
const MAX_CACHED_TASK_ERROR_MESSAGE_LENGTH = 4_096
const MAX_WEB_CLIENTS_PER_PRINCIPAL = 16
const MAX_WEB_CLIENT_NONCE_LENGTH = 64
const DEFAULT_HTTP_CLIENT_IDLE_TTL_MS = 5 * 60_000
const WEB_CLIENT_NONCE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/u
const gzipAsync = promisify(gzip)
const log = createLogger('web-service')
const STATIC_RESPONSE_SECURITY_HEADERS = {
  'content-security-policy':
    "default-src 'self'; script-src 'self'; worker-src 'self' blob:; style-src 'self' 'unsafe-inline'; img-src 'self' data: https: blob:; font-src 'self' data:; media-src 'self' https: blob:; frame-src 'self'; connect-src 'self' ws: wss:; frame-ancestors 'none'",
  'x-frame-options': 'DENY',
  'referrer-policy': 'no-referrer'
} as const

const importReadinessRequest = z.strictObject({
  sourcePath: z
    .string()
    .min(1)
    .max(32768)
    .regex(/\.science$/i)
    .refine((path) => isAbsolute(path) && !path.includes('\0'))
})

async function isReadableSessionPackage(path: string): Promise<boolean> {
  try {
    if (!(await stat(path)).isFile()) return false
    const file = await open(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0))
    try {
      const metadata = await file.stat()
      return metadata.isFile() && metadata.size <= PACKAGE_MAX_BYTES
    } finally {
      await file.close()
    }
  } catch {
    return false
  }
}

// Remote Browser access is an application session, not authority over native host lifecycle and
// shell integration. The catalog keeps that authority decision aligned with renderer installation.
const remoteEventChannels = new Set(
  RENDERER_CONTRACT_CATALOG.flatMap(({ channel, surfaceInstallation }) =>
    channel && surfaceInstallation.remoteWeb === 'web-event' ? [channel] : []
  )
)
export const REMOTE_LOCAL_ONLY_RPC_CHANNELS = new Set(
  RENDERER_CONTRACT_CATALOG.flatMap(({ channel, surfaceInstallation }) =>
    channel !== null &&
    surfaceInstallation.localWeb === 'web-rpc' &&
    surfaceInstallation.remoteWeb !== 'web-rpc'
      ? [channel]
      : []
  )
)

const MIME_TYPES: Record<string, string> = {
  '.css': 'text/css; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.woff2': 'font/woff2'
}

const COMPRESSIBLE_EXTENSIONS = new Set(['.css', '.html', '.js', '.mjs', '.json', '.svg'])

type WebServerOptions = {
  fetchPreview?: (request: Request, remote?: boolean) => Promise<Response>
  host: string
  port: number
  token: string
  openLoginBrowser?: (url: string) => Promise<void>
  staticRoot: string
  dictationAvailable?: boolean
  applicationCommands: Pick<ApplicationCommandComposition, 'localWeb' | 'remoteWeb'>
  applicationEvents: ApplicationEventSource
  permissionApprovalPresence?: PermissionApprovalPresence
  eventHeartbeatIntervalMs?: number
  requestBodyBudgets?: RequestBodyBudgets
  webClientRetention?: Readonly<{
    maxClientsPerPrincipal?: number
    httpIdleTtlMs?: number
  }>
  externalAccess?: ExternalWebAccess
  admitMutation?: () => (() => void) | undefined
  tasks?: Pick<
    HeadlessTaskApi,
    | 'listProjects'
    | 'createProject'
    | 'updateProject'
    | 'listSessions'
    | 'getSession'
    | 'startRun'
    | 'getRun'
    | 'cancelRun'
    | 'subscribeProgress'
    | 'listArtifacts'
    | 'acquireArtifact'
    | 'runWithCallerContext'
  > &
    Partial<
      Pick<
        HeadlessTaskApi,
        | 'sessionFilm'
        | 'supportsSessionFilms'
        | 'releaseRemoteClient'
        | 'supportsSubmissions'
        | 'supportsRunUploadInputs'
        | 'submitRun'
        | 'getSubmission'
        | 'supportsNotebookContinuation'
        | 'continueNotebook'
        | 'getSessionPlan'
        | 'respondSessionPlan'
        | 'listInteractions'
        | 'getInteraction'
        | 'respondPermission'
        | 'setRunInteractionMode'
        | 'supportsTaskQuestions'
        | 'answerQuestion'
        | 'resolveActiveRun'
        | 'getProjectSessionDefaults'
        | 'updateProjectSessionDefaults'
        | 'getSessionConfiguration'
        | 'listSessionBranches'
        | 'listSessionHistory'
        | 'listProjectFiles'
        | 'readProjectFile'
        | 'uploadProjectFile'
        | 'getProjectFileUpload'
        | 'switchSessionBranch'
        | 'listNotebookRuns'
        | 'getNotebookRun'
        | 'getNotebookRunDetail'
        | 'readNotebookRunOutput'
        | 'getNotebookResources'
        | 'releaseNotebookResources'
        | 'updateSessionConfiguration'
        | 'listConnectors'
        | 'getConnector'
        | 'setConnectorEnabled'
        | 'addConnector'
        | 'updateConnector'
        | 'removeConnector'
        | 'testConnector'
        | 'listCredentials'
        | 'createCredential'
        | 'updateCredential'
        | 'getAgentRouting'
        | 'updateAgentRouting'
        | 'doctor'
        | 'bootstrap'
        | 'prepareNotebookEnvironment'
        | 'supportsNotebookRuntimeSelection'
        | 'listNotebookRuntimes'
        | 'configureNotebookRuntime'
        | 'supportsNotebookEnvironmentOperations'
        | 'startNotebookEnvironmentOperation'
        | 'getNotebookEnvironmentOperation'
        | 'cancelNotebookEnvironmentOperation'
        | 'supportsNotebookProtectionSetup'
        | 'startNotebookProtectionOperation'
        | 'getNotebookProtectionOperation'
        | 'executeNotebook'
        | 'getNotebookRun'
        | 'installCli'
        | 'listRuntimes'
        | 'listComputeHosts'
        | 'saveComputeHost'
        | 'testComputeHost'
        | 'removeComputeHost'
        | 'setComputeHostPassword'
        | 'submitComputeHostPassword'
        | 'getComputeHostPasswordHandoff'
        | 'updateProjectArchive'
        | 'updateSessionArchive'
      >
    >
  waitUntilTasksReady?: () => Promise<void>
  onShutdownRequest?: () => void
  bootstrap: {
    appName: string
    appVersion: string
    configRoot: string
    platform: string
    versions: { electron?: string; chrome?: string; node: string }
  }
}

type RequestBodyBudgets = Readonly<{
  perRequestBytes: number
  perClientInFlightBytes: number
  serverInFlightBytes: number
}>

type RequestBodyBudgetDimension = 'request' | 'client' | 'server'

type RequestBodyBudgetLease = {
  clientId: string
  reservedBytes: number
  released: boolean
}

class RequestBodyBudgetExceededError extends Error {
  readonly name = 'RequestBodyBudgetExceededError'

  constructor(readonly dimension: RequestBodyBudgetDimension) {
    super(
      dimension === 'request'
        ? 'Request body is too large.'
        : dimension === 'client'
          ? 'Too many request body bytes are already in flight for this client.'
          : 'The server is temporarily at its request body capacity.'
    )
  }
}

class RequestBodyBudgetRegistry {
  private serverInFlightBytes = 0
  private readonly clientInFlightBytes = new Map<string, number>()
  private readonly requestLeases = new WeakMap<IncomingMessage, RequestBodyBudgetLease>()

  constructor(private readonly budgets: RequestBodyBudgets) {
    for (const [name, value] of Object.entries(budgets)) {
      if (!Number.isSafeInteger(value) || value <= 0) {
        throw new TypeError(`${name} must be a positive safe integer.`)
      }
    }
  }

  reserve(request: IncomingMessage, clientId: string, bytes: number): RequestBodyBudgetLease {
    const lease: RequestBodyBudgetLease = { clientId, reservedBytes: 0, released: false }
    this.increase(lease, bytes)
    this.requestLeases.set(request, lease)
    return lease
  }

  increase(lease: RequestBodyBudgetLease, bytes: number): void {
    if (lease.released) throw new Error('Cannot increase a released request body budget lease.')
    if (!Number.isSafeInteger(bytes) || bytes < 0) {
      throw new TypeError('Request body budget increments must be non-negative safe integers.')
    }

    const requestBytes = lease.reservedBytes + bytes
    if (requestBytes > this.budgets.perRequestBytes) {
      throw new RequestBodyBudgetExceededError('request')
    }
    const clientBytes = (this.clientInFlightBytes.get(lease.clientId) ?? 0) + bytes
    if (clientBytes > this.budgets.perClientInFlightBytes) {
      throw new RequestBodyBudgetExceededError('client')
    }
    const serverBytes = this.serverInFlightBytes + bytes
    if (serverBytes > this.budgets.serverInFlightBytes) {
      throw new RequestBodyBudgetExceededError('server')
    }

    lease.reservedBytes = requestBytes
    this.serverInFlightBytes = serverBytes
    if (clientBytes === 0) this.clientInFlightBytes.delete(lease.clientId)
    else this.clientInFlightBytes.set(lease.clientId, clientBytes)
  }

  release(request: IncomingMessage): void {
    const lease = this.requestLeases.get(request)
    if (!lease) return
    this.requestLeases.delete(request)
    if (lease.released) return
    lease.released = true
    this.serverInFlightBytes -= lease.reservedBytes
    const clientBytes = (this.clientInFlightBytes.get(lease.clientId) ?? 0) - lease.reservedBytes
    if (clientBytes === 0) this.clientInFlightBytes.delete(lease.clientId)
    else this.clientInFlightBytes.set(lease.clientId, clientBytes)
  }
}

class WebClientCapacityExceededError extends Error {
  readonly name = 'WebClientCapacityExceededError'

  constructor() {
    super('Too many active Web clients for this authenticated principal.')
  }
}

class InvalidWebClientNonceError extends Error {
  readonly name = 'InvalidWebClientNonceError'

  constructor() {
    super('Web client identifier must be one ASCII token of at most 64 characters.')
  }
}

type RetainedWebClient = {
  principalId: string
  clientId: string
  httpRequests: number
  sockets: number
  browserDisconnectedAt?: number
  idleTimer?: ReturnType<typeof setTimeout>
}

type WebClientLease = Readonly<{
  isCurrent: () => boolean
  release: (disconnected?: boolean, browserDisconnected?: boolean) => void
}>

export class WebClientLeaseRegistry {
  private readonly clientsByPrincipal = new Map<string, Map<string, RetainedWebClient>>()
  private disposed = false

  constructor(
    private readonly releaseClient: (clientId: string, principalId: string) => void,
    private readonly maxClientsPerPrincipal = MAX_WEB_CLIENTS_PER_PRINCIPAL,
    private readonly httpIdleTtlMs = DEFAULT_HTTP_CLIENT_IDLE_TTL_MS
  ) {
    if (!Number.isSafeInteger(maxClientsPerPrincipal) || maxClientsPerPrincipal <= 0) {
      throw new TypeError('maxClientsPerPrincipal must be a positive safe integer.')
    }
    if (!Number.isSafeInteger(httpIdleTtlMs) || httpIdleTtlMs <= 0) {
      throw new TypeError('httpIdleTtlMs must be a positive safe integer.')
    }
  }

  acquireHttp(principalId: string, clientNonce: string, clientId: string): WebClientLease {
    return this.acquire(principalId, clientNonce, clientId, 'httpRequests')
  }

  acquireSocket(principalId: string, clientNonce: string, clientId: string): WebClientLease {
    return this.acquire(principalId, clientNonce, clientId, 'sockets')
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    const principalClients = [...this.clientsByPrincipal.values()]
    const clients = principalClients.flatMap((clients) => [...clients.values()])
    for (const clients of principalClients) clients.clear()
    this.clientsByPrincipal.clear()
    const failures: unknown[] = []
    for (const client of clients) {
      if (client.idleTimer) clearTimeout(client.idleTimer)
      try {
        this.releaseClient(client.clientId, client.principalId)
      } catch (error) {
        failures.push(error)
      }
    }
    if (failures.length > 0) throw new AggregateError(failures, 'Web client cleanup failed.')
  }

  private acquire(
    principalId: string,
    clientNonce: string,
    clientId: string,
    kind: 'httpRequests' | 'sockets'
  ): WebClientLease {
    if (this.disposed) throw new Error('Web client lease registry is disposed.')
    const clients = this.clientsByPrincipal.get(principalId) ?? new Map<string, RetainedWebClient>()
    let client = clients.get(clientNonce)
    if (!client) {
      if (clients.size >= this.maxClientsPerPrincipal) {
        const idle = [...clients].find(
          ([, candidate]) => candidate.httpRequests === 0 && candidate.sockets === 0
        )
        if (!idle) throw new WebClientCapacityExceededError()
        clients.delete(idle[0])
        if (idle[1].idleTimer) clearTimeout(idle[1].idleTimer)
        this.releaseClient(idle[1].clientId, principalId)
      }
      client = { principalId, clientId, httpRequests: 0, sockets: 0 }
    } else if (client.clientId !== clientId) {
      throw new Error('Web client identity changed within one principal scope.')
    }
    if (client.idleTimer) {
      clearTimeout(client.idleTimer)
      delete client.idleTimer
    }
    clients.delete(clientNonce)
    clients.set(clientNonce, client)
    this.clientsByPrincipal.set(principalId, clients)
    client[kind] += 1
    let released = false

    return Object.freeze({
      isCurrent: () => !released && clients.get(clientNonce) === client,
      release: (disconnected = false, browserDisconnected = false) => {
        if (released) return
        released = true
        if (clients.get(clientNonce) !== client) return
        client[kind] -= 1
        // Both transports own the same preview resources. Disconnect order must
        // not shorten the grace period, nor may an HTTP request extend it forever.
        if (browserDisconnected) client.browserDisconnectedAt = Date.now()
        const grace =
          client.browserDisconnectedAt === undefined
            ? 0
            : Math.max(0, client.browserDisconnectedAt + browserReconnectMs - Date.now())
        if (
          !grace &&
          (kind === 'sockets' || disconnected) &&
          client.sockets === 0 &&
          client.httpRequests === 0
        ) {
          clients.delete(clientNonce)
          if (clients.size === 0) this.clientsByPrincipal.delete(principalId)
          if (client.idleTimer) clearTimeout(client.idleTimer)
          this.releaseClient(client.clientId, client.principalId)
          return
        }
        clients.delete(clientNonce)
        clients.set(clientNonce, client)
        if (client.httpRequests === 0 && client.sockets === 0) {
          client.idleTimer = setTimeout(() => {
            if (
              clients.get(clientNonce) !== client ||
              client.httpRequests !== 0 ||
              client.sockets !== 0
            ) {
              return
            }
            clients.delete(clientNonce)
            if (clients.size === 0) this.clientsByPrincipal.delete(principalId)
            delete client.idleTimer
            this.releaseClient(client.clientId, client.principalId)
          }, grace || this.httpIdleTtlMs)
          client.idleTimer.unref()
        }
      }
    })
  }
}

// Keep the remote payload allowlisted: the full bootstrap also carries host-local diagnostics.
const remoteWebBootstrap = ({
  appName,
  appVersion,
  platform,
  versions
}: WebServerOptions['bootstrap']): Omit<WebServerOptions['bootstrap'], 'configRoot'> => ({
  appName,
  appVersion,
  platform,
  versions
})

const publicApplicationCommandError = (
  error: unknown
): ReturnType<typeof toApplicationCommandErrorEnvelope> =>
  error instanceof ApplicationCommandError
    ? toApplicationCommandErrorEnvelope(error)
    : { code: 'command-failed', message: INTERNAL_SERVER_ERROR_MESSAGE }

const applicationCommandErrorStatus = (error: ApplicationCommandError): number => {
  if (error.code === 'invalid-command-arguments' || error.code.startsWith('csl-')) return 400
  if (error.code === 'command-unavailable' || error.code === 'bookmark-not-found') return 404
  if (
    error.code === 'edit-conflict' ||
    error.code === 'session-details-conflict' ||
    error.code === 'session-revision-conflict' ||
    error.code === 'session-package-busy' ||
    error.code === 'session-package-operation-conflict' ||
    error.code === 'session-package-review-unavailable'
  )
    return 409
  return 500
}

// Optional authentication boundary for a loopback reverse proxy. The normal localhost token path
// remains unchanged; an isolated remote-access adapter can authenticate its own origin/cookies or
// render a pairing page without coupling the web server to a tunnel provider.

export type RunningWebServer = {
  port: number
  listenExternal?: (host: string, port: number) => Promise<number>
  stopExternal?: () => Promise<void>
  // Invalidates retained replay access before closing the matching remotely authorized sockets.
  closeExternalConnections: (principalId?: string) => void
  close: () => Promise<void>
}

class WebRpcResponseBudgetExceededError extends Error {
  readonly name = 'WebRpcResponseBudgetExceededError'

  constructor() {
    super('RPC response exceeds the 16 MiB byte budget.')
  }
}

const json = (
  response: ServerResponse,
  status: number,
  value: unknown,
  maxBytes = Number.POSITIVE_INFINITY
): void => {
  // Cleanup can fail after a streamed response. Never replace bytes already sent to the client.
  if (response.writableEnded || response.destroyed) return
  if (response.headersSent) {
    response.destroy()
    return
  }
  const content = stringifyRpcJson(value)
  const contentBytes = Buffer.byteLength(content)
  if (contentBytes > maxBytes) throw new WebRpcResponseBudgetExceededError()
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(contentBytes),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff'
  })
  response.end(content)
}

const hasValidUrlPathEncoding = (pathname: string): boolean => {
  try {
    decodeURI(pathname)
    return true
  } catch {
    return false
  }
}

const webRpcError = (
  response: ServerResponse,
  status: number,
  code: WebRpcErrorCode,
  message: string,
  parameters?: ApplicationCommandError['parameters']
): void => {
  json(response, status, {
    protocolVersion: WEB_RPC_PROTOCOL_VERSION,
    ok: false,
    error: { code, message, ...(parameters ? { parameters } : {}) }
  })
}

const declaredContentLength = (request: IncomingMessage): number | undefined => {
  const value = request.headers['content-length']
  if (typeof value !== 'string' || !/^\d+$/u.test(value)) return undefined
  const length = Number(value)
  return Number.isSafeInteger(length) ? length : undefined
}

const closeRequestAfterResponse = (request: IncomingMessage, response: ServerResponse): void => {
  response.shouldKeepAlive = false
  if (!response.headersSent) response.setHeader('connection', 'close')
  if (response.writableFinished) request.destroy()
  else response.once('finish', () => request.destroy())
}

const parseClientNonce = (values: readonly string[]): string => {
  if (values.length === 0) return 'web'
  const value = values[0]
  if (
    values.length !== 1 ||
    value.length > MAX_WEB_CLIENT_NONCE_LENGTH ||
    !WEB_CLIENT_NONCE_PATTERN.test(value)
  ) {
    throw new InvalidWebClientNonceError()
  }
  return value
}

const requestClientNonce = (request: IncomingMessage): string =>
  parseClientNonce(request.headersDistinct['x-open-science-client'] ?? [])

const authorizedClientId = (principalId: string, clientNonce: string): string =>
  `${principalId}:${clientNonce}`

const readJsonBody = async (
  request: IncomingMessage,
  response: ServerResponse,
  registry: RequestBodyBudgetRegistry,
  clientId: string,
  maxBytes = MAX_RPC_BODY_BYTES
): Promise<unknown> => {
  const declared = declaredContentLength(request)
  let lease: RequestBodyBudgetLease
  try {
    if (declared !== undefined && declared > maxBytes)
      throw new RequestBodyBudgetExceededError('request')
    lease = registry.reserve(request, clientId, declared ?? 0)
  } catch (error) {
    if (error instanceof RequestBodyBudgetExceededError) {
      closeRequestAfterResponse(request, response)
    }
    throw error
  }
  const chunks: Buffer[] = []
  let size = 0
  try {
    for await (const chunk of request) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      size += buffer.length
      if (size > maxBytes) throw new RequestBodyBudgetExceededError('request')
      if (declared === undefined) registry.increase(lease, buffer.length)
      chunks.push(buffer)
    }
  } catch (error) {
    if (error instanceof RequestBodyBudgetExceededError) {
      closeRequestAfterResponse(request, response)
    }
    throw error
  }
  if (chunks.length === 0) return {}
  return parseRpcJson(Buffer.concat(chunks, size).toString('utf8'))
}

const taskErrorStatus = (error: TaskApiError): number => {
  if (error.code === 'task_relay_required' || error.code === 'task_delegation_required') return 403
  if (error.code === 'notebook_setup_failed' || error.code === 'film_export_setup_required')
    return 503
  if (error.code === 'submission_unavailable') return 503
  if (error.code === 'project_file_upload_failed') return 422
  if (
    error.code === 'submission_conflict' ||
    error.code === 'request_id_conflict' ||
    error.code === 'interaction_revision_conflict' ||
    error.code === 'question_already_answered' ||
    error.code === 'notebook_environment_operation_conflict' ||
    error.code === 'notebook_runtime_unavailable' ||
    error.code === 'notebook_runtime_selection_required' ||
    error.code === 'notebook_continuation_expired' ||
    error.code === 'session_read_only' ||
    error.code === 'film_busy' ||
    error.code === 'film_generation_changed' ||
    error.code === 'session_branch_conflict' ||
    error.code === 'session_history_cursor_stale' ||
    error.code === 'notebook_run_cursor_stale' ||
    error.code === 'session_project_mismatch' ||
    error.code === 'notebook_resource_confirmation_required' ||
    error.code === 'notebook_resource_release_unavailable'
  )
    return 409
  if (error.code === 'invalid_request') return 400
  if (error.code === 'invalid_configuration') return 400
  if (
    error.code === 'session_busy' ||
    error.code === 'session_revision_conflict' ||
    error.code === 'project_conflict' ||
    error.code === 'session_archived' ||
    error.code === 'project_archived'
  ) {
    return 409
  }
  return 404
}

const parseTaskPlanResponseRequest = (value: unknown): TaskPlanResponseRequest => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new TaskApiError('invalid_request', 'Plan response must be an object.')
  }
  const candidate = value as Record<string, unknown>
  if (
    Object.keys(candidate).some(
      (key) =>
        ![
          'projectId',
          'artifactVersionId',
          'expectedRevision',
          'expectedBranchId',
          'expectedModeRevision',
          'source',
          'feedback',
          'decision'
        ].includes(key)
    ) ||
    (candidate.projectId !== undefined &&
      (typeof candidate.projectId !== 'string' || !candidate.projectId.trim())) ||
    (candidate.source !== 'user_relay' && candidate.source !== 'delegated_agent') ||
    (candidate.source === 'delegated_agent' &&
      (!Number.isSafeInteger(candidate.expectedModeRevision) ||
        (candidate.expectedModeRevision as number) < 0)) ||
    (candidate.source === 'user_relay' && candidate.expectedModeRevision !== undefined) ||
    typeof candidate.artifactVersionId !== 'string' ||
    candidate.artifactVersionId.trim().length === 0 ||
    typeof candidate.expectedBranchId !== 'string' ||
    !candidate.expectedBranchId.trim() ||
    !Number.isSafeInteger(candidate.expectedRevision) ||
    (candidate.expectedRevision as number) < 0
  ) {
    throw new TaskApiError(
      'invalid_request',
      'Relay the user’s decision for the exact Plan Artifact Version and revision they reviewed.'
    )
  }
  const reviewedPlan = {
    source: candidate.source as TaskPlanResponseRequest['source'],
    ...(candidate.source === 'delegated_agent'
      ? { expectedModeRevision: candidate.expectedModeRevision as number }
      : {}),
    ...(typeof candidate.projectId === 'string' ? { projectId: candidate.projectId.trim() } : {}),
    artifactVersionId: candidate.artifactVersionId.trim(),
    expectedBranchId: candidate.expectedBranchId.trim(),
    expectedRevision: candidate.expectedRevision as number
  }
  if (
    (candidate.decision === 'approved' || candidate.decision === 'rejected') &&
    !('feedback' in candidate)
  ) {
    return { ...reviewedPlan, decision: candidate.decision }
  }
  if (
    typeof candidate.feedback === 'string' &&
    candidate.feedback.trim() &&
    !('decision' in candidate)
  ) {
    return { ...reviewedPlan, feedback: candidate.feedback.trim() }
  }
  throw new TaskApiError(
    'invalid_request',
    'Supply an approval, a rejection, or revision feedback.'
  )
}

const parseTaskInteractionScope = (params: URLSearchParams): TaskInteractionScope => {
  const runId = params.get('runId')?.trim()
  const projectId = params.get('projectId')?.trim()
  const sessionId = params.get('sessionId')?.trim()
  if (runId && !params.has('projectId') && !params.has('sessionId')) return { runId }
  if (!params.has('runId') && projectId && sessionId) return { projectId, sessionId }
  throw new TaskApiError('invalid_request', 'Supply runId or both projectId and sessionId.')
}

const questionAnswer = z
  .strictObject({
    expectedRevision: z.number().int().nonnegative(),
    expectedBranchId: z.string().trim().min(1).max(1000),
    source: z.enum(['user_relay', 'known_context']),
    action: z.enum(['accept', 'decline']),
    answers: z
      .array(
        z.union([
          z.strictObject({ fieldId: z.string().min(1).max(1000), status: z.literal('skipped') }),
          z.strictObject({
            fieldId: z.string().min(1).max(1000),
            status: z.literal('answered').optional(),
            value: z.union([
              z.string().max(4000),
              z.number(),
              z.boolean(),
              z.array(z.string().max(1000)).max(64)
            ])
          })
        ])
      )
      .max(16)
      .optional()
  })
  .refine(
    (body) => body.action === 'accept' || !body.answers?.length
  ) satisfies z.ZodType<TaskQuestionResponse>

class ExternalAuthorizationExpiredError extends Error {
  constructor() {
    super('Remote access authorization expired.')
    this.name = 'ExternalAuthorizationExpiredError'
  }
}

class IdempotencyConflictError extends Error {
  constructor() {
    super('Idempotency-Key was already used with a different request body.')
    this.name = 'IdempotencyConflictError'
  }
}

class IdempotencyUnavailableError extends Error {
  constructor() {
    super('Idempotency replay capacity is temporarily unavailable.')
    this.name = 'IdempotencyUnavailableError'
  }
}

type TaskIdempotencyEntry = {
  ownerScope: string
  fingerprint: string
  expiresAt: number
  reservedBytes: number
  result: Promise<unknown>
}

export class TaskIdempotencyRegistry {
  private readonly entries = new Map<string, TaskIdempotencyEntry>()
  private readonly usageByOwner = new Map<string, { entries: number; reservedBytes: number }>()
  private reservedBytes = 0

  constructor(
    private readonly maxEntries = MAX_TASK_IDEMPOTENCY_ENTRIES,
    private readonly maxBytes = MAX_TASK_IDEMPOTENCY_BYTES,
    private readonly now: () => number = Date.now,
    private readonly maxEntriesPerOwner = MAX_TASK_IDEMPOTENCY_ENTRIES_PER_PRINCIPAL,
    private readonly maxBytesPerOwner = MAX_TASK_IDEMPOTENCY_BYTES_PER_PRINCIPAL
  ) {}

  async run<Result>(
    scope: string,
    fingerprint: string,
    reservedBytes: number,
    operation: () => Promise<Result>,
    ownerScope = 'default'
  ): Promise<Result> {
    const now = this.now()
    for (const [key, entry] of this.entries) {
      if (entry.expiresAt <= now) this.delete(key, entry)
    }

    const existing = this.entries.get(scope)
    if (existing) {
      if (existing.fingerprint !== fingerprint) throw new IdempotencyConflictError()
      return existing.result as Promise<Result>
    }

    const ownerUsage = this.usageByOwner.get(ownerScope) ?? { entries: 0, reservedBytes: 0 }
    if (
      this.entries.size >= this.maxEntries ||
      reservedBytes > this.maxBytes - this.reservedBytes ||
      ownerUsage.entries >= this.maxEntriesPerOwner ||
      reservedBytes > this.maxBytesPerOwner - ownerUsage.reservedBytes
    ) {
      throw new IdempotencyUnavailableError()
    }

    const result = Promise.resolve()
      .then(operation)
      .catch((error: unknown) => {
        if (error instanceof TaskApiError) {
          throw new TaskApiError(
            error.code,
            error.message.slice(0, MAX_CACHED_TASK_ERROR_MESSAGE_LENGTH)
          )
        }
        throw new Error(INTERNAL_SERVER_ERROR_MESSAGE)
      })
    this.entries.set(scope, {
      ownerScope,
      fingerprint,
      expiresAt: now + TASK_IDEMPOTENCY_TTL_MS,
      reservedBytes,
      result
    })
    this.reservedBytes += reservedBytes
    this.usageByOwner.set(ownerScope, {
      entries: ownerUsage.entries + 1,
      reservedBytes: ownerUsage.reservedBytes + reservedBytes
    })
    return result
  }

  clear(): void {
    this.entries.clear()
    this.usageByOwner.clear()
    this.reservedBytes = 0
  }

  private delete(key: string, entry: TaskIdempotencyEntry): void {
    if (!this.entries.delete(key)) return
    this.reservedBytes -= entry.reservedBytes
    const ownerUsage = this.usageByOwner.get(entry.ownerScope)
    if (!ownerUsage) return
    if (ownerUsage.entries === 1) {
      this.usageByOwner.delete(entry.ownerScope)
      return
    }
    this.usageByOwner.set(entry.ownerScope, {
      entries: ownerUsage.entries - 1,
      reservedBytes: ownerUsage.reservedBytes - entry.reservedBytes
    })
  }
}

const idempotencyKey = (request: IncomingMessage): string | undefined => {
  const value = request.headers['idempotency-key']
  if (value === undefined) return undefined
  if (Array.isArray(value) || value.length === 0 || value.length > MAX_IDEMPOTENCY_KEY_LENGTH) {
    throw new TaskApiError(
      'invalid_request',
      `Idempotency-Key must contain between 1 and ${MAX_IDEMPOTENCY_KEY_LENGTH} characters.`
    )
  }
  return value
}

const runIdempotentTask = <Result>(
  registry: TaskIdempotencyRegistry,
  request: IncomingMessage,
  url: URL,
  callerContext: CallerContext,
  ownerScope: string,
  body: unknown,
  operation: () => Promise<Result>
): Promise<Result> => {
  const key = idempotencyKey(request)
  if (key === undefined) return operation()
  const scope = JSON.stringify([
    callerContext.location,
    callerContext.clientId,
    request.method,
    url.pathname,
    key
  ])
  const serializedBody = JSON.stringify(body)
  const fingerprint = createHash('sha256').update(serializedBody).digest('hex')
  // Project responses may retain request-derived strings; reserve twice the UTF-8 body plus fixed
  // Promise/result/error overhead so the registry has both an entry limit and a memory budget.
  const reservedBytes = Math.max(
    MIN_TASK_IDEMPOTENCY_ENTRY_BYTES,
    Buffer.byteLength(serializedBody) * 2 + MIN_TASK_IDEMPOTENCY_ENTRY_BYTES
  )
  return registry.run(scope, fingerprint, reservedBytes, operation, ownerScope)
}

const assertExternalAuthorizationCurrent = (
  authorization: ExternalWebAccessAuthorization | undefined
): void => {
  if (authorization && !authorization.isCurrent()) {
    throw new ExternalAuthorizationExpiredError()
  }
}

const taskError = (response: ServerResponse, error: unknown): void => {
  if (error instanceof RequestBodyBudgetExceededError) {
    const status = error.dimension === 'request' ? 413 : error.dimension === 'client' ? 429 : 503
    json(response, status, {
      error: {
        code:
          error.dimension === 'request'
            ? 'payload_too_large'
            : error.dimension === 'client'
              ? 'client_busy'
              : 'server_busy',
        message: error.message
      }
    })
    return
  }
  if (error instanceof SyntaxError) {
    json(response, 400, {
      error: { code: 'invalid_request', message: 'Request body must be valid JSON.' }
    })
    return
  }
  if (error instanceof ExternalAuthorizationExpiredError) {
    json(response, 401, {
      error: { code: 'unauthorized', message: error.message }
    })
    return
  }
  if (error instanceof IdempotencyConflictError) {
    json(response, 409, {
      error: { code: 'idempotency_conflict', message: error.message }
    })
    return
  }
  if (error instanceof IdempotencyUnavailableError) {
    json(response, 503, {
      error: { code: 'idempotency_unavailable', message: error.message }
    })
    return
  }
  if (error instanceof PlanCommandError) {
    json(response, error.code === 'invalid-plan' ? 400 : 409, {
      error: { code: error.code, message: error.message }
    })
    return
  }
  if (error instanceof TaskApiError) {
    json(response, taskErrorStatus(error), {
      error: { code: error.code, message: error.message }
    })
    return
  }
  json(response, 500, {
    error: {
      code: 'internal_error',
      message: INTERNAL_SERVER_ERROR_MESSAGE
    }
  })
}

// Only this fixed bridge shares the application's origin. Film bytes execute in a data
// document so a 3D player's nested srcdoc frames can share its opaque origin.
const filmBootstrap = `<script>
onmessage = event => {
  if (event.source !== parent || !(event.data instanceof ArrayBuffer)) return
  onmessage = null
  document.open()
  document.write(new TextDecoder().decode(event.data))
  document.close()
}
parent.postMessage('film-frame-ready', '*')
</script>`
const filmViewer = `<!doctype html><meta charset="utf-8"><style>
html,body,iframe{width:100%;height:100%;margin:0;border:0;display:block}
</style><script>
let bytes, ready = false
onmessage = event => {
  const frame = document.querySelector('iframe').contentWindow
  if (event.source === parent && event.origin === location.origin && event.data instanceof ArrayBuffer) bytes = event.data
  if (event.source === frame && event.origin === 'null' && event.data === 'film-frame-ready') ready = true
  if (bytes && ready) {
    onmessage = null
    frame.postMessage(bytes, '*', [bytes])
    bytes = undefined
  }
}
</script><iframe sandbox="allow-scripts allow-same-origin" src="data:text/html;base64,${Buffer.from(filmBootstrap).toString('base64')}"></iframe>`

const streamPreview = async (
  request: IncomingMessage,
  response: ServerResponse,
  url: URL,
  fetchPreview: WebServerOptions['fetchPreview'],
  authorization?: ExternalWebAccessAuthorization
): Promise<void> => {
  const previewPath = url.pathname.slice('/preview/'.length)
  const slash = previewPath.indexOf('/')
  const resourceId = slash === -1 ? previewPath : previewPath.slice(0, slash)
  const suffix = slash === -1 ? '' : previewPath.slice(slash)
  if (!resourceId) {
    response.writeHead(404).end()
    return
  }

  await streamPreviewResource(
    request,
    response,
    fetchPreview,
    `open-science-preview://${encodeURIComponent(resourceId)}${suffix}${url.search}`,
    authorization,
    {},
    !authorization && request.headers['x-open-science-film-download'] === 'flac'
  )
}

const streamPreviewResource = async (
  request: IncomingMessage,
  response: ServerResponse,
  fetchPreview: WebServerOptions['fetchPreview'],
  resourceUrl: string,
  authorization?: ExternalWebAccessAuthorization,
  responseOverrides: Record<string, string> = {},
  compactFilm = false
): Promise<void> => {
  const abortController = new AbortController()
  const abortOnDisconnect = (): void => {
    if (!response.writableFinished) abortController.abort()
  }
  response.once('close', abortOnDisconnect)
  response.once('error', abortOnDisconnect)
  const headers = new Headers()
  if (request.headers.range) headers.set('range', request.headers.range)
  try {
    if (response.destroyed) return
    assertExternalAuthorizationCurrent(authorization)
    if (!fetchPreview) throw new Error('Managed preview serving is not configured.')
    const upstream = await fetchPreview(
      new Request(resourceUrl, {
        method: request.method,
        headers,
        signal: abortController.signal
      }),
      Boolean(authorization)
    )
    // Recheck before committing headers; an already committed read may drain.
    if (abortController.signal.aborted || (authorization && !authorization.isCurrent())) {
      abortController.abort()
      await upstream.body?.cancel().catch(() => undefined)
      if (!response.destroyed) throw new ExternalAuthorizationExpiredError()
      return
    }
    const responseHeaders: Record<string, string> = {}
    upstream.headers.forEach((value, key) => {
      if (!['connection', 'transfer-encoding'].includes(key.toLowerCase()))
        responseHeaders[key] = value
    })
    Object.assign(responseHeaders, responseOverrides)
    if (
      compactFilm &&
      request.method === 'GET' &&
      upstream.status === 200 &&
      upstream.headers.get('content-type') === 'application/octet-stream'
    ) {
      try {
        // The managed preview protocol pins its source and sets an exact Content-Length.
        const length = upstream.headers.get('content-length')
        if (!length || !/^\d+$/.test(length)) throw new Error('Missing film download size')
        assertResearchVideoPlayerSize(Number(length))
      } catch (error) {
        await upstream.body?.cancel()
        throw error
      }
      const html = Buffer.from(await upstream.arrayBuffer())
      const compact = await compactResearchFilmHtml(html, abortController.signal)
      abortController.signal.throwIfAborted()
      response.writeHead(200, {
        ...responseHeaders,
        'content-length': compact.length,
        'cache-control': 'no-store',
        'accept-ranges': 'none'
      })
      response.end(compact)
      return
    }
    response.writeHead(upstream.status, responseHeaders)
    if (!upstream.body || request.method === 'HEAD') {
      response.end()
      return
    }
    try {
      const source = Readable.fromWeb(upstream.body as unknown as NodeReadableStream<Uint8Array>)
      await pipeline(source, response, { signal: abortController.signal })
    } catch (error) {
      if (!abortController.signal.aborted) throw error
    }
  } catch (error) {
    if (!response.headersSent) assertExternalAuthorizationCurrent(authorization)
    throw error
  } finally {
    response.off('close', abortOnDisconnect)
    response.off('error', abortOnDisconnect)
  }
}

const isHtmlArtifact = (artifact: { name: string; mimeType?: string }): boolean => {
  const extension = artifact.name.slice(artifact.name.lastIndexOf('.')).toLowerCase()
  const mimeType = artifact.mimeType?.split(';', 1)[0]?.trim().toLowerCase()
  return extension === '.html' || extension === '.htm' || mimeType === 'text/html'
}

const artifactContentResponseOverrides = (
  artifact: { name: string; mimeType?: string },
  disposition: string | null
): Record<string, string> => {
  if (disposition === 'inline') {
    if (!isHtmlArtifact(artifact)) {
      throw new TaskApiError(
        'invalid_request',
        'Inline artifact display is only supported for HTML files.'
      )
    }
    return {
      'content-disposition': 'inline',
      'content-type': 'text/html; charset=utf-8',
      'referrer-policy': 'no-referrer'
    }
  }
  if (disposition !== null && disposition !== 'attachment') {
    throw new TaskApiError(
      'invalid_request',
      'Artifact disposition must be either attachment or inline.'
    )
  }
  return {
    'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(artifact.name)}`
  }
}

const builtinBrowserTargetSchema = z.union([
  z.strictObject({}),
  z.strictObject({ section: z.enum(['model', 'notebook']) }),
  z.strictObject({ projectId: z.string().min(1).max(512), sessionId: z.string().min(1).max(512) })
])

const resolveSessionBrowserTarget = async (
  tasks: NonNullable<WebServerOptions['tasks']>,
  localOrigin: string,
  projectId: string,
  sessionId: string
): Promise<{ url: URL; sessionId: string }> => {
  const session = await tasks.getSession(sessionId, projectId)
  const url = new URL('/', localOrigin)
  url.searchParams.set('project', projectId)
  url.searchParams.set('session', session.id)
  return { url, sessionId: session.id }
}

const handleTaskApiRequest = async (
  request: IncomingMessage,
  response: ServerResponse,
  url: URL,
  localOrigin: string,
  tasks: NonNullable<WebServerOptions['tasks']>,
  callerContext: CallerContext,
  idempotencyOwnerScope: string,
  requestBodyClientId: string,
  requestBodyBudgetRegistry: RequestBodyBudgetRegistry,
  idempotencyRegistry: TaskIdempotencyRegistry,
  issueBuiltinBrowserLogin: (target: URL) => { url: string; expiresAt: string } | undefined,
  isBuiltinBrowserListener: boolean,
  externalAuthorization?: ExternalWebAccessAuthorization,
  waitUntilTasksReady?: () => Promise<void>,
  fetchPreview?: WebServerOptions['fetchPreview'],
  localBearer?: boolean
): Promise<boolean> =>
  tasks.runWithCallerContext(callerContext, async () => {
    const reply = (status: number, body: unknown): void => {
      assertExternalAuthorizationCurrent(externalAuthorization)
      json(response, status, body)
    }
    try {
      await waitUntilTasksReady?.()
      if (url.pathname === '/api/v1/builtin-browser' && request.method === 'POST') {
        if (!localBearer || !isBuiltinBrowserListener) {
          reply(403, {
            error: { code: 'forbidden', message: 'Local browser launcher authorization required.' }
          })
          return true
        }
        const parsed = builtinBrowserTargetSchema.safeParse(
          await readJsonBody(
            request,
            response,
            requestBodyBudgetRegistry,
            requestBodyClientId,
            MAX_BUILTIN_BROWSER_TARGET_BYTES
          )
        )
        if (!parsed.success)
          throw new TaskApiError('invalid_request', 'Specify a valid local browser target.')
        const target = parsed.data
        const destination =
          'projectId' in target
            ? (
                await resolveSessionBrowserTarget(
                  tasks,
                  localOrigin,
                  target.projectId,
                  target.sessionId
                )
              ).url
            : new URL('/', localOrigin)
        if ('section' in target) {
          destination.searchParams.set(
            'settings',
            target.section === 'notebook' ? 'runtimes' : 'model'
          )
        }
        const login = issueBuiltinBrowserLogin(destination)
        if (!login) {
          reply(429, {
            error: { code: 'client_busy', message: 'Too many pending browser logins.' }
          })
          return true
        }
        reply(200, { data: login })
        return true
      }
      const filmMatch =
        /^\/api\/v1\/sessions\/([^/]+)\/film\/(generate|status|cancel|export)$/.exec(url.pathname)
      if (
        filmMatch &&
        request.method === 'POST' &&
        tasks.sessionFilm &&
        tasks.supportsSessionFilms?.()
      ) {
        if (!localBearer) {
          reply(403, {
            error: { code: 'forbidden', message: 'Film requires local authentication.' }
          })
          return true
        }
        const input = await readJsonBody(
          request,
          response,
          requestBodyBudgetRegistry,
          requestBodyClientId
        )
        const controller = new AbortController()
        const abort = (): void => controller.abort()
        response.once('close', abort)
        if (response.destroyed) abort()
        // The final headers include a digest of the finished MP4. Keep HTTP clients
        // waiting for those headers alive during long renders.
        const processing =
          filmMatch[2] === 'export'
            ? setInterval(() => {
                if (!response.destroyed && !response.headersSent) response.writeProcessing()
              }, 30_000).unref()
            : undefined
        try {
          const result = await tasks.sessionFilm(
            decodeURIComponent(filmMatch[1]),
            filmMatch[2] as import('./session-film').FilmAction,
            input,
            controller.signal
          )
          if ('dispose' in result) {
            try {
              response.writeHead(200, {
                'Content-Type': result.contentType,
                'Content-Length': result.size,
                'X-Open-Science-Sha256': result.sha256,
                'Content-Disposition': 'attachment',
                'Cache-Control': 'no-store',
                'Content-Security-Policy': 'sandbox',
                'X-Content-Type-Options': 'nosniff'
              })
              await pipeline(createReadStream(result.path), response, { signal: controller.signal })
            } finally {
              await result.dispose()
            }
          } else reply(200, { data: result })
        } finally {
          clearInterval(processing)
          response.off('close', abort)
        }
        return true
      }
      const computeHostMatch = url.pathname.match(
        /^\/api\/v1\/compute\/hosts(?:\/([^/]+)\/test|\/([^/]+))?$/
      )
      if (computeHostMatch) {
        if (!localBearer) {
          reply(403, {
            error: {
              code: 'forbidden',
              message: 'Compute Host management requires a local CLI or MCP connection.'
            }
          })
          return true
        }
        assertExternalAuthorizationCurrent(externalAuthorization)
        const testProviderId = computeHostMatch[1]
          ? decodeURIComponent(computeHostMatch[1])
          : undefined
        const providerId = computeHostMatch[2] ? decodeURIComponent(computeHostMatch[2]) : undefined
        if (testProviderId && request.method === 'POST' && tasks.testComputeHost) {
          reply(200, { data: await tasks.testComputeHost({ providerId: testProviderId }) })
          return true
        }
        if (providerId && request.method === 'DELETE' && tasks.removeComputeHost) {
          reply(200, { data: await tasks.removeComputeHost({ providerId }) })
          return true
        }
        if (!testProviderId && !providerId && request.method === 'GET' && tasks.listComputeHosts) {
          const cursor = url.searchParams.get('cursor') ?? undefined
          const rawLimit = url.searchParams.get('limit')
          const limit = rawLimit === null ? undefined : Number(rawLimit)
          reply(200, { data: await tasks.listComputeHosts({ cursor, limit }) })
          return true
        }
        if (!testProviderId && !providerId && request.method === 'PUT' && tasks.saveComputeHost) {
          const body = await readJsonBody(
            request,
            response,
            requestBodyBudgetRegistry,
            requestBodyClientId
          )
          reply(200, { data: await tasks.saveComputeHost(body) })
          return true
        }
      }
      const computePasswordHandoffMatch = url.pathname.match(
        /^\/api\/v1\/compute\/hosts\/password-handoff(?:\/([^/]+)(\/password)?)?$/
      )
      if (computePasswordHandoffMatch) {
        if (!localBearer) {
          reply(403, {
            error: {
              code: 'forbidden',
              message: 'Compute Host management requires a local CLI or MCP connection.'
            }
          })
          return true
        }
        assertExternalAuthorizationCurrent(externalAuthorization)
        const handoffId = computePasswordHandoffMatch[1]
          ? decodeURIComponent(computePasswordHandoffMatch[1])
          : undefined
        const submittingPassword = computePasswordHandoffMatch[2] === '/password'
        if (handoffId && request.method === 'GET' && tasks.getComputeHostPasswordHandoff) {
          reply(200, { data: await tasks.getComputeHostPasswordHandoff({ handoffId }) })
          return true
        }
        if (
          handoffId &&
          submittingPassword &&
          request.method === 'POST' &&
          url.pathname.endsWith('/password') &&
          tasks.submitComputeHostPassword
        ) {
          const body = await readJsonBody(
            request,
            response,
            requestBodyBudgetRegistry,
            requestBodyClientId
          )
          reply(200, {
            data: await tasks.submitComputeHostPassword({
              ...(body as Record<string, unknown>),
              handoffId
            })
          })
          return true
        }
        if (!handoffId && request.method === 'POST' && tasks.setComputeHostPassword) {
          const body = await readJsonBody(
            request,
            response,
            requestBodyBudgetRegistry,
            requestBodyClientId
          )
          reply(200, { data: await tasks.setComputeHostPassword(body) })
          return true
        }
      }
      if (url.pathname === '/api/v1/doctor' && request.method === 'GET' && tasks.doctor) {
        assertExternalAuthorizationCurrent(externalAuthorization)
        const data = await tasks.doctor()
        reply(200, { data })
        return true
      }
      if (url.pathname === '/api/v1/bootstrap' && request.method === 'POST' && tasks.bootstrap) {
        const body = await readJsonBody(
          request,
          response,
          requestBodyBudgetRegistry,
          requestBodyClientId
        )
        if (isProviderSetupAction((body as { action?: unknown } | null)?.action) && !localBearer) {
          reply(403, {
            error: {
              code: 'forbidden',
              message: 'Provider setup requires a local CLI or MCP connection.'
            }
          })
          return true
        }
        assertExternalAuthorizationCurrent(externalAuthorization)
        const data = await tasks.bootstrap(
          body as import('../../shared/bootstrap').BootstrapRequest
        )
        reply(200, { data })
        return true
      }
      if (url.pathname === '/api/v1/cli/install' && request.method === 'POST' && tasks.installCli) {
        assertExternalAuthorizationCurrent(externalAuthorization)
        reply(200, { data: await tasks.installCli() })
        return true
      }
      if (
        url.pathname === '/api/v1/notebook-environment' &&
        request.method === 'POST' &&
        tasks.prepareNotebookEnvironment
      ) {
        const body = await readJsonBody(
          request,
          response,
          requestBodyBudgetRegistry,
          requestBodyClientId
        )
        const language = (body as { language?: unknown } | null)?.language
        if ((language !== 'python' && language !== 'r') || Object.keys(body as object).length !== 1)
          throw new TaskApiError('invalid_request', 'Supply only a Notebook language: python or r.')
        assertExternalAuthorizationCurrent(externalAuthorization)
        await tasks.prepareNotebookEnvironment(language)
        reply(200, { data: {} })
        return true
      }
      if (
        url.pathname === '/api/v1/notebook-runtimes' &&
        tasks.supportsNotebookRuntimeSelection?.()
      ) {
        if (request.method === 'GET' && tasks.listNotebookRuntimes) {
          reply(200, { data: await tasks.listNotebookRuntimes(url.searchParams.get('language')) })
          return true
        }
        if (request.method === 'POST' && tasks.configureNotebookRuntime) {
          const body = await readJsonBody(
            request,
            response,
            requestBodyBudgetRegistry,
            requestBodyClientId
          )
          reply(200, { data: await tasks.configureNotebookRuntime(body) })
          return true
        }
      }
      const protectionOperation = url.pathname.match(
        /^\/api\/v1\/notebook-network-protection\/operations\/([A-Za-z0-9_-]{1,128})$/
      )
      if (protectionOperation && tasks.supportsNotebookProtectionSetup?.()) {
        if (!localBearer || externalAuthorization) {
          reply(403, {
            error: {
              code: 'access_denied',
              message: 'Notebook protection setup requires a local CLI or MCP connection.'
            }
          })
          return true
        }
        const operationId = protectionOperation[1]
        if (request.method === 'PUT' && tasks.startNotebookProtectionOperation) {
          const body = await readJsonBody(
            request,
            response,
            requestBodyBudgetRegistry,
            requestBodyClientId
          )
          if (
            (body as { confirm?: unknown } | null)?.confirm !== true ||
            Object.keys(body as object).length !== 1
          )
            throw new TaskApiError(
              'invalid_request',
              'Confirm the requested Windows Notebook protection setup.'
            )
          reply(202, { data: await tasks.startNotebookProtectionOperation(operationId) })
          return true
        }
        if (request.method === 'GET' && tasks.getNotebookProtectionOperation) {
          reply(200, { data: tasks.getNotebookProtectionOperation(operationId) })
          return true
        }
      }
      const notebookExecutionMatch = url.pathname.match(/^\/api\/v1\/notebook-executions\/([^/]+)$/)
      if (notebookExecutionMatch && request.method === 'PUT' && tasks.executeNotebook) {
        const body = await readJsonBody(
          request,
          response,
          requestBodyBudgetRegistry,
          requestBodyClientId
        )
        assertExternalAuthorizationCurrent(externalAuthorization)
        reply(202, {
          data: await tasks.executeNotebook(decodeURIComponent(notebookExecutionMatch[1]), body)
        })
        return true
      }
      const notebookRunMatch = url.pathname.match(/^\/api\/v1\/notebook-runs\/([^/]+)$/)
      if (notebookRunMatch && request.method === 'GET' && tasks.getNotebookRun) {
        assertExternalAuthorizationCurrent(externalAuthorization)
        const projectId = url.searchParams.get('projectId')
        const sessionId = url.searchParams.get('sessionId')
        const branchId = url.searchParams.get('branchId')
        if (!projectId || !sessionId || !branchId)
          throw new TaskApiError(
            'invalid_request',
            'Notebook run lookup requires projectId, sessionId and branchId.'
          )
        reply(200, {
          data: await tasks.getNotebookRun({
            projectId,
            sessionId,
            branchId,
            requestId: decodeURIComponent(notebookRunMatch[1])
          })
        })
        return true
      }
      const environmentOperation = url.pathname.match(
        /^\/api\/v1\/notebook-environment\/operations\/([A-Za-z0-9_-]{1,128})$/
      )
      if (environmentOperation && tasks.supportsNotebookEnvironmentOperations?.()) {
        if (externalAuthorization) {
          reply(403, {
            error: { code: 'access_denied', message: 'Notebook setup requires a local connection.' }
          })
          return true
        }
        const operationId = environmentOperation[1]
        if (request.method === 'PUT' && tasks.startNotebookEnvironmentOperation) {
          const body = await readJsonBody(
            request,
            response,
            requestBodyBudgetRegistry,
            requestBodyClientId
          )
          const { language, action } = (body ?? {}) as { language?: unknown; action?: unknown }
          if (
            (language !== 'python' && language !== 'r') ||
            (action !== 'prepare' && action !== 'repair') ||
            Object.keys(body as object).length !== 2
          )
            throw new TaskApiError(
              'invalid_request',
              'Supply a Notebook language and a prepare or repair action.'
            )
          reply(200, {
            data: tasks.startNotebookEnvironmentOperation({ operationId, language, action })
          })
          return true
        }
        if (request.method === 'GET' || request.method === 'DELETE') {
          const language = url.searchParams.get('language')
          if (language !== 'python' && language !== 'r')
            throw new TaskApiError('invalid_request', 'Supply a Notebook language: python or r.')
          const target = { operationId, language } as const
          const data =
            request.method === 'GET'
              ? tasks.getNotebookEnvironmentOperation?.(target)
              : tasks.cancelNotebookEnvironmentOperation?.(target)
          if (data) {
            reply(200, { data })
            return true
          }
        }
      }
      if (url.pathname === '/api/v1/runtimes' && request.method === 'GET' && tasks.listRuntimes) {
        assertExternalAuthorizationCurrent(externalAuthorization)
        const data = await tasks.listRuntimes()
        reply(200, { data })
        return true
      }
      const connectorMatch = url.pathname.match(
        /^\/api\/v1\/connectors(?:\/([^/]+)(?:\/(enabled|test))?)?$/
      )
      const credentialMatch = url.pathname.match(/^\/api\/v1\/credentials(?:\/([^/]+))?$/)
      if (connectorMatch || credentialMatch) {
        const match = connectorMatch ?? credentialMatch!
        const id = match[1] ? decodeURIComponent(match[1]) : undefined
        const action = match[2]
        let body: unknown
        if (['POST', 'PATCH', 'PUT'].includes(request.method ?? '') && action !== 'test') {
          body = await readJsonBody(
            request,
            response,
            requestBodyBudgetRegistry,
            requestBodyClientId
          )
          if (!body || typeof body !== 'object' || Array.isArray(body)) {
            throw new TaskApiError('invalid_request', 'Configuration must be a JSON object.')
          }
        }
        assertExternalAuthorizationCurrent(externalAuthorization)
        let operation: (() => Promise<unknown>) | undefined
        if (connectorMatch) {
          if (!id && request.method === 'GET' && tasks.listConnectors)
            operation = () => tasks.listConnectors!()
          else if (!id && request.method === 'POST' && tasks.addConnector)
            operation = () =>
              tasks.addConnector!(body as Parameters<HeadlessTaskApi['addConnector']>[0])
          else if (id && !action && request.method === 'GET' && tasks.getConnector)
            operation = () => tasks.getConnector!(id)
          else if (id && !action && request.method === 'PATCH' && tasks.updateConnector)
            operation = () =>
              tasks.updateConnector!(id, body as Parameters<HeadlessTaskApi['updateConnector']>[1])
          else if (id && !action && request.method === 'DELETE' && tasks.removeConnector)
            operation = () => tasks.removeConnector!(id)
          else if (
            id &&
            action === 'enabled' &&
            request.method === 'PUT' &&
            tasks.setConnectorEnabled
          )
            operation = () => tasks.setConnectorEnabled!(id, (body as { enabled: boolean }).enabled)
          else if (id && action === 'test' && request.method === 'POST' && tasks.testConnector)
            operation = () => tasks.testConnector!(id)
        } else {
          if (!id && request.method === 'GET' && tasks.listCredentials)
            operation = () => tasks.listCredentials!()
          else if (!id && request.method === 'POST' && tasks.createCredential)
            operation = () =>
              tasks.createCredential!(body as Parameters<HeadlessTaskApi['createCredential']>[0])
          else if (id && request.method === 'PATCH' && tasks.updateCredential)
            operation = () =>
              tasks.updateCredential!(
                id,
                body as Parameters<HeadlessTaskApi['updateCredential']>[1]
              )
        }
        if (operation) {
          const data = await operation()
          reply(200, { data })
          return true
        }
      }
      if (url.pathname === '/api/v1/projects' && request.method === 'GET') {
        assertExternalAuthorizationCurrent(externalAuthorization)
        reply(200, {
          data: await tasks.listProjects({
            includeArchived: url.searchParams.get('includeArchived') === 'true'
          })
        })
        return true
      }
      if (url.pathname === '/api/v1/projects' && request.method === 'POST') {
        const body = (await readJsonBody(
          request,
          response,
          requestBodyBudgetRegistry,
          requestBodyClientId
        )) as CreateTaskProjectRequest
        assertExternalAuthorizationCurrent(externalAuthorization)
        reply(201, {
          data: await runIdempotentTask(
            idempotencyRegistry,
            request,
            url,
            callerContext,
            idempotencyOwnerScope,
            body,
            () => tasks.createProject(body)
          )
        })
        return true
      }
      const projectSessionDefaultsMatch = url.pathname.match(
        /^\/api\/v1\/projects\/([^/]+)\/session-defaults$/
      )
      if (
        projectSessionDefaultsMatch &&
        request.method === 'GET' &&
        tasks.getProjectSessionDefaults
      ) {
        assertExternalAuthorizationCurrent(externalAuthorization)
        reply(200, {
          data: await tasks.getProjectSessionDefaults(
            decodeURIComponent(projectSessionDefaultsMatch[1])
          )
        })
        return true
      }
      if (
        projectSessionDefaultsMatch &&
        request.method === 'PATCH' &&
        tasks.updateProjectSessionDefaults
      ) {
        const body = (await readJsonBody(
          request,
          response,
          requestBodyBudgetRegistry,
          requestBodyClientId
        )) as UpdateProjectSessionDefaultsRequest
        assertExternalAuthorizationCurrent(externalAuthorization)
        reply(200, {
          data: await tasks.updateProjectSessionDefaults(
            decodeURIComponent(projectSessionDefaultsMatch[1]),
            body
          )
        })
        return true
      }
      const projectFilesMatch = url.pathname.match(/^\/api\/v1\/projects\/([^/]+)\/files$/)
      if (projectFilesMatch && request.method === 'POST' && tasks.listProjectFiles) {
        const body = (await readJsonBody(
          request,
          response,
          requestBodyBudgetRegistry,
          requestBodyClientId
        )) as Record<string, unknown>
        assertExternalAuthorizationCurrent(externalAuthorization)
        reply(200, {
          data: await tasks.listProjectFiles({
            ...body,
            projectId: decodeURIComponent(projectFilesMatch[1])
          })
        })
        return true
      }
      if (projectFilesMatch && request.method === 'GET' && tasks.listProjectFiles) {
        const projectId = decodeURIComponent(projectFilesMatch[1])
        const collectionKind = url.searchParams.get('collection') ?? 'all'
        const sessionId = url.searchParams.get('sessionId') ?? undefined
        const collection =
          collectionKind === 'all'
            ? { kind: 'all' as const }
            : collectionKind === 'uploads'
              ? { kind: 'uploads' as const }
              : collectionKind === 'sessionArtifacts' && sessionId
                ? { kind: 'sessionArtifacts' as const, sessionId }
                : ({ kind: collectionKind } as ListProjectFilesRequest['collection'])
        const limitValue = url.searchParams.get('limit')
        const limit =
          limitValue === null ? 20 : /^\d+$/u.test(limitValue) ? Number(limitValue) : NaN
        const cursor = url.searchParams.get('cursor') ?? undefined
        const filenameContains = url.searchParams.get('filenameContains') ?? undefined
        const search = filenameContains === undefined ? undefined : { filenameContains }
        assertExternalAuthorizationCurrent(externalAuthorization)
        reply(200, {
          data: await tasks.listProjectFiles({
            projectId,
            collection,
            ...(search ? { search } : {}),
            ...(cursor ? { cursor } : {}),
            limit
          } satisfies ListProjectFilesRequest)
        })
        return true
      }
      const projectFileReadMatch = url.pathname.match(/^\/api\/v1\/projects\/([^/]+)\/files\/read$/)
      const projectFileUploadStatusMatch = url.pathname.match(
        /^\/api\/v1\/project-file-uploads\/([^/]+)$/
      )
      if (projectFileUploadStatusMatch && request.method === 'GET' && tasks.getProjectFileUpload) {
        if (!canRelayTaskInteraction(callerContext))
          throw new TaskApiError(
            'task_relay_required',
            'Upload status requires a local authenticated Task connection.'
          )
        assertExternalAuthorizationCurrent(externalAuthorization)
        reply(200, {
          data: await tasks.getProjectFileUpload(
            decodeURIComponent(projectFileUploadStatusMatch[1])
          )
        })
        return true
      }
      const projectFileUploadMatch = url.pathname.match(
        /^\/api\/v1\/projects\/([^/]+)\/files\/upload$/
      )
      if (projectFileUploadMatch && request.method === 'POST' && tasks.uploadProjectFile) {
        if (!canRelayTaskInteraction(callerContext))
          throw new TaskApiError(
            'task_relay_required',
            'Project file uploads require a local authenticated Task connection.'
          )
        const body = (await readJsonBody(
          request,
          response,
          requestBodyBudgetRegistry,
          requestBodyClientId
        )) as Record<string, unknown>
        assertExternalAuthorizationCurrent(externalAuthorization)
        reply(200, {
          data: await tasks.uploadProjectFile({
            ...body,
            projectId: decodeURIComponent(projectFileUploadMatch[1])
          })
        })
        return true
      }
      if (projectFileReadMatch && request.method === 'POST' && tasks.readProjectFile) {
        const body = (await readJsonBody(
          request,
          response,
          requestBodyBudgetRegistry,
          requestBodyClientId
        )) as Omit<ReadProjectFileRequest, 'projectId'>
        assertExternalAuthorizationCurrent(externalAuthorization)
        reply(200, {
          data: await tasks.readProjectFile({
            ...body,
            projectId: decodeURIComponent(projectFileReadMatch[1])
          } satisfies ReadProjectFileRequest)
        })
        return true
      }
      const projectMatch = url.pathname.match(/^\/api\/v1\/projects\/([^/]+)$/)
      if (projectMatch && request.method === 'PATCH') {
        const body = (await readJsonBody(
          request,
          response,
          requestBodyBudgetRegistry,
          requestBodyClientId
        )) as UpdateTaskProjectRequest
        assertExternalAuthorizationCurrent(externalAuthorization)
        reply(200, {
          data: await tasks.updateProject(decodeURIComponent(projectMatch[1]), body)
        })
        return true
      }
      const projectArchiveMatch = url.pathname.match(/^\/api\/v1\/projects\/([^/]+)\/archive$/)
      if (projectArchiveMatch && request.method === 'PATCH' && tasks.updateProjectArchive) {
        const body = (await readJsonBody(
          request,
          response,
          requestBodyBudgetRegistry,
          requestBodyClientId
        )) as Record<string, unknown>
        assertExternalAuthorizationCurrent(externalAuthorization)
        reply(200, {
          data: await tasks.updateProjectArchive({
            id: decodeURIComponent(projectArchiveMatch[1]),
            archived: body.archived as boolean,
            expectedArchiveRevision: body.expectedArchiveRevision as number
          })
        })
        return true
      }
      if (url.pathname === '/api/v1/sessions' && request.method === 'GET') {
        assertExternalAuthorizationCurrent(externalAuthorization)
        const projectId =
          url.searchParams.get('project') ?? url.searchParams.get('projectId') ?? undefined
        const includeArchived = url.searchParams.get('includeArchived') === 'true'
        reply(200, {
          data: includeArchived
            ? await tasks.listSessions(projectId, { includeArchived: true })
            : await tasks.listSessions(projectId)
        })
        return true
      }
      if (
        url.pathname === '/api/v1/settings/agent-routing' &&
        request.method === 'GET' &&
        tasks.getAgentRouting
      ) {
        assertExternalAuthorizationCurrent(externalAuthorization)
        reply(200, { data: await tasks.getAgentRouting() })
        return true
      }
      if (
        url.pathname === '/api/v1/settings/agent-routing' &&
        request.method === 'PATCH' &&
        tasks.updateAgentRouting
      ) {
        const body = (await readJsonBody(
          request,
          response,
          requestBodyBudgetRegistry,
          requestBodyClientId
        )) as UpdateTaskAgentRoutingRequest
        assertExternalAuthorizationCurrent(externalAuthorization)
        reply(200, { data: await tasks.updateAgentRouting(body) })
        return true
      }
      const submissionMatch = url.pathname.match(/^\/api\/v1\/run-submissions\/([^/]+)$/)
      if (
        submissionMatch &&
        tasks.submitRun &&
        tasks.getSubmission &&
        (request.method === 'PUT' || request.method === 'GET')
      ) {
        assertExternalAuthorizationCurrent(externalAuthorization)
        if (callerContext.location !== 'local') {
          reply(403, {
            error: { code: 'forbidden', message: 'Durable submissions require local access.' }
          })
          return true
        }
        const requestId = decodeURIComponent(submissionMatch[1])
        if (request.method === 'GET') {
          reply(200, { data: await tasks.getSubmission(requestId) })
        } else {
          const body = await readJsonBody(
            request,
            response,
            requestBodyBudgetRegistry,
            requestBodyClientId
          )
          reply(202, {
            data: await tasks.submitRun(requestId, body as StartTaskRunRequest)
          })
        }
        return true
      }

      const notebookContinuationMatch = url.pathname.match(
        /^\/api\/v1\/notebook-continuations\/([^/]+)$/
      )
      if (notebookContinuationMatch && request.method === 'PUT' && tasks.continueNotebook) {
        if (!canRelayTaskInteraction(callerContext)) {
          throw new TaskApiError(
            'task_relay_required',
            'Notebook continuation requires a local authenticated Task connection.'
          )
        }
        const body = await readJsonBody(
          request,
          response,
          requestBodyBudgetRegistry,
          requestBodyClientId
        )
        assertExternalAuthorizationCurrent(externalAuthorization)
        reply(202, {
          data: await tasks.continueNotebook(decodeURIComponent(notebookContinuationMatch[1]), body)
        })
        return true
      }

      if (url.pathname === '/api/v1/runs' && request.method === 'POST') {
        const body = (await readJsonBody(
          request,
          response,
          requestBodyBudgetRegistry,
          requestBodyClientId
        )) as StartTaskRunRequest
        assertExternalAuthorizationCurrent(externalAuthorization)
        reply(202, {
          data: await runIdempotentTask(
            idempotencyRegistry,
            request,
            url,
            callerContext,
            idempotencyOwnerScope,
            body,
            () => tasks.startRun(body)
          )
        })
        return true
      }

      const runMatch = url.pathname.match(/^\/api\/v1\/runs\/([^/]+)$/)
      if (runMatch && request.method === 'GET') {
        assertExternalAuthorizationCurrent(externalAuthorization)
        reply(200, { data: await tasks.getRun(decodeURIComponent(runMatch[1])) })
        return true
      }
      const modeMatch = url.pathname.match(/^\/api\/v1\/runs\/([^/]+)\/interaction-mode$/)
      if (modeMatch && request.method === 'PUT' && tasks.setRunInteractionMode) {
        if (!canRelayTaskInteraction(callerContext))
          throw new TaskApiError(
            'task_relay_required',
            'Task delegation requires a local authenticated Task connection.'
          )
        const input: unknown = await readJsonBody(
          request,
          response,
          requestBodyBudgetRegistry,
          requestBodyClientId
        )
        if (
          !input ||
          typeof input !== 'object' ||
          Array.isArray(input) ||
          Object.keys(input).length !== 2 ||
          !('interactionMode' in input) ||
          (input.interactionMode !== 'relay' && input.interactionMode !== 'delegate') ||
          !('expectedRevision' in input) ||
          typeof input.expectedRevision !== 'number' ||
          !Number.isSafeInteger(input.expectedRevision) ||
          input.expectedRevision < 0
        )
          throw new TaskApiError(
            'invalid_request',
            'Supply the current revision and relay or delegate.'
          )
        reply(200, {
          data: await tasks.setRunInteractionMode(decodeURIComponent(modeMatch[1]), {
            interactionMode: input.interactionMode,
            expectedRevision: input.expectedRevision
          })
        })
        return true
      }
      const interactionMatch = url.pathname.match(/^\/api\/v1\/interactions(?:\/([^/]+))?$/)
      const permissionResponseMatch = url.pathname.match(
        /^\/api\/v1\/interactions\/([^/]+)\/permission$/
      )
      if (permissionResponseMatch && request.method === 'POST' && tasks.respondPermission) {
        if (!canRelayTaskInteraction(callerContext)) {
          throw new TaskApiError(
            'task_relay_required',
            'Permission responses require a local authenticated Task connection.'
          )
        }
        const scope = parseTaskInteractionScope(url.searchParams)
        const input: unknown = await readJsonBody(
          request,
          response,
          requestBodyBudgetRegistry,
          requestBodyClientId
        )
        if (
          !input ||
          typeof input !== 'object' ||
          Array.isArray(input) ||
          Object.keys(input).some(
            (key) =>
              ![
                'optionId',
                'source',
                'expectedRevision',
                'expectedModeRevision',
                'expectedBranchId',
                'expectedLanguage'
              ].includes(key)
          ) ||
          !('optionId' in input) ||
          typeof input.optionId !== 'string' ||
          !input.optionId.trim() ||
          !('expectedBranchId' in input) ||
          typeof input.expectedBranchId !== 'string' ||
          !input.expectedBranchId.trim() ||
          ('expectedLanguage' in input &&
            !['python', 'r', 'repl', 'bash'].some(
              (language) => language === input.expectedLanguage
            )) ||
          !('expectedRevision' in input) ||
          typeof input.expectedRevision !== 'number' ||
          !Number.isSafeInteger(input.expectedRevision) ||
          input.expectedRevision < 0 ||
          !('source' in input) ||
          (input.source !== 'user_relay' && input.source !== 'delegated_agent') ||
          (input.source === 'delegated_agent' &&
            (!('expectedModeRevision' in input) ||
              typeof input.expectedModeRevision !== 'number' ||
              !Number.isSafeInteger(input.expectedModeRevision) ||
              input.expectedModeRevision < 0)) ||
          (input.source === 'user_relay' && 'expectedModeRevision' in input)
        ) {
          throw new TaskApiError(
            'invalid_request',
            'Supply the current permission option, branch, revision and decision source.'
          )
        }
        reply(200, {
          data: await tasks.respondPermission(
            decodeURIComponent(permissionResponseMatch[1]),
            scope,
            input as TaskPermissionResponse
          )
        })
        return true
      }
      if (
        interactionMatch &&
        request.method === 'GET' &&
        tasks.getInteraction &&
        tasks.listInteractions
      ) {
        assertExternalAuthorizationCurrent(externalAuthorization)
        const scope = parseTaskInteractionScope(url.searchParams)
        const id = interactionMatch[1] ? decodeURIComponent(interactionMatch[1]) : undefined
        const data = id
          ? await tasks.getInteraction(id, scope)
          : await tasks.listInteractions(scope)
        reply(200, { data })
        return true
      }
      const questionAnswerMatch = url.pathname.match(/^\/api\/v1\/interactions\/([^/]+)\/answer$/)
      if (questionAnswerMatch && request.method === 'POST' && tasks.answerQuestion) {
        if (!canRelayTaskInteraction(callerContext))
          throw new TaskApiError(
            'task_relay_required',
            'Question responses require a local authenticated Task connection.'
          )
        const scope = parseTaskInteractionScope(url.searchParams)
        const result = questionAnswer.safeParse(
          await readJsonBody(request, response, requestBodyBudgetRegistry, requestBodyClientId)
        )
        if (!result.success)
          throw new TaskApiError(
            'invalid_request',
            'Specify the reviewed question revision, active branch, and a valid answer or decline decision.'
          )
        reply(200, {
          data: await tasks.answerQuestion(
            decodeURIComponent(questionAnswerMatch[1]),
            scope,
            result.data
          )
        })
        return true
      }
      const cancelRunMatch = url.pathname.match(/^\/api\/v1\/runs\/([^/]+)\/cancel$/)
      if (cancelRunMatch && request.method === 'POST') {
        await readJsonBody(request, response, requestBodyBudgetRegistry, requestBodyClientId)
        assertExternalAuthorizationCurrent(externalAuthorization)
        reply(200, {
          data: await tasks.cancelRun(decodeURIComponent(cancelRunMatch[1]))
        })
        return true
      }
      const sessionPlanMatch = url.pathname.match(/^\/api\/v1\/sessions\/([^/]+)\/plan$/)
      if (sessionPlanMatch && request.method === 'GET' && tasks.getSessionPlan) {
        assertExternalAuthorizationCurrent(externalAuthorization)
        reply(200, {
          data: await tasks.getSessionPlan(decodeURIComponent(sessionPlanMatch[1]))
        })
        return true
      }
      const sessionPlanResponseMatch = url.pathname.match(
        /^\/api\/v1\/sessions\/([^/]+)\/plan\/respond$/
      )
      if (sessionPlanResponseMatch && request.method === 'POST' && tasks.respondSessionPlan) {
        if (!canRelayTaskInteraction(callerContext)) {
          throw new TaskApiError(
            'task_relay_required',
            'Plan responses require a local authenticated Task connection.'
          )
        }
        const body = parseTaskPlanResponseRequest(
          await readJsonBody(request, response, requestBodyBudgetRegistry, requestBodyClientId)
        )
        assertExternalAuthorizationCurrent(externalAuthorization)
        reply(200, {
          data: await tasks.respondSessionPlan(
            decodeURIComponent(sessionPlanResponseMatch[1]),
            body
          )
        })
        return true
      }
      const historyMatch = url.pathname.match(/^\/api\/v1\/sessions\/([^/]+)\/(branches|history)$/)
      if (historyMatch && request.method === 'GET') {
        const readRequest = {
          ...Object.fromEntries(url.searchParams),
          sessionId: decodeURIComponent(historyMatch[1]),
          ...(url.searchParams.get('limit') === null
            ? {}
            : {
                limit: /^\d+$/u.test(url.searchParams.get('limit')!)
                  ? Number(url.searchParams.get('limit'))
                  : NaN
              })
        }
        if (!localBearer) {
          reply(403, {
            error: {
              code: 'forbidden',
              message: 'Session history requires a local CLI or MCP connection.'
            }
          })
          return true
        }
        const query = Object.fromEntries(url.searchParams)
        if ('sessionId' in query || Object.keys(query).length !== url.searchParams.size) {
          throw new TaskApiError(
            'invalid_request',
            'Session history query parameters must be unique.'
          )
        }
        assertExternalAuthorizationCurrent(externalAuthorization)
        let data
        if (historyMatch[2] === 'branches') {
          if (!tasks.listSessionBranches) return false
          data = await tasks.listSessionBranches(readRequest)
        } else {
          if (!tasks.listSessionHistory) return false
          data = await tasks.listSessionHistory(readRequest)
        }
        reply(200, {
          data
        })
        return true
      }
      const notebookRunsMatch = url.pathname.match(
        /^\/api\/v1\/sessions\/([^/]+)\/notebook-runs(?:\/([^/]+)(\/output)?)?$/
      )
      if (notebookRunsMatch && request.method === 'GET') {
        if (!localBearer) {
          reply(403, {
            error: {
              code: 'forbidden',
              message: 'Notebook history requires a local CLI or MCP connection.'
            }
          })
          return true
        }
        assertExternalAuthorizationCurrent(externalAuthorization)
        const sessionId = decodeURIComponent(notebookRunsMatch[1])
        const projectId = url.searchParams.get('projectId')
        const branchId = url.searchParams.get('branchId')
        if (!projectId || !branchId)
          throw new TaskApiError('invalid_request', 'Project and branch are required.')
        if (notebookRunsMatch[3]) {
          if (!tasks.readNotebookRunOutput) return false
          const readIndex = (key: string): number | undefined => {
            const value = url.searchParams.get(key)
            if (value === null) return undefined
            return /^\d+$/u.test(value) ? Number(value) : NaN
          }
          const mimeType = url.searchParams.get('mimeType')
          reply(200, {
            data: await tasks.readNotebookRunOutput({
              projectId,
              sessionId,
              branchId,
              runId: decodeURIComponent(notebookRunsMatch[2]),
              field: url.searchParams.get('field'),
              offset: readIndex('offset'),
              ...(url.searchParams.has('outputIndex')
                ? { outputIndex: readIndex('outputIndex') }
                : {}),
              ...(mimeType === null ? {} : { mimeType })
            })
          })
        } else if (notebookRunsMatch[2]) {
          if (!tasks.getNotebookRunDetail) return false
          reply(200, {
            data: await tasks.getNotebookRunDetail({
              projectId,
              sessionId,
              branchId,
              runId: decodeURIComponent(notebookRunsMatch[2])
            })
          })
        } else {
          if (!tasks.listNotebookRuns) return false
          const limitValue = url.searchParams.get('limit')
          const limit =
            limitValue === null ? undefined : /^\d+$/u.test(limitValue) ? Number(limitValue) : NaN
          reply(200, {
            data: await tasks.listNotebookRuns({
              projectId,
              sessionId,
              branchId,
              ...(url.searchParams.get('cursor')
                ? { cursor: url.searchParams.get('cursor')! }
                : {}),
              ...(limit === undefined ? {} : { limit })
            })
          })
        }
        return true
      }
      const notebookResourcesMatch = url.pathname.match(
        /^\/api\/v1\/projects\/([^/]+)\/sessions\/([^/]+)\/notebook-resources$/
      )
      if (notebookResourcesMatch && request.method === 'GET' && tasks.getNotebookResources) {
        if (!localBearer) {
          reply(403, {
            error: {
              code: 'forbidden',
              message: 'Notebook resource management requires a local CLI or MCP connection.'
            }
          })
          return true
        }
        assertExternalAuthorizationCurrent(externalAuthorization)
        const operationId = url.searchParams.get('operationId')
        reply(200, {
          data: await tasks.getNotebookResources({
            projectId: decodeURIComponent(notebookResourcesMatch[1]),
            sessionId: decodeURIComponent(notebookResourcesMatch[2]),
            ...(operationId ? { operationId } : {})
          })
        })
        return true
      }
      if (notebookResourcesMatch && request.method === 'POST' && tasks.releaseNotebookResources) {
        if (!localBearer) {
          reply(403, {
            error: {
              code: 'forbidden',
              message: 'Notebook resource management requires a local CLI or MCP connection.'
            }
          })
          return true
        }
        const body = (await readJsonBody(
          request,
          response,
          requestBodyBudgetRegistry,
          requestBodyClientId
        )) as Record<string, unknown>
        assertExternalAuthorizationCurrent(externalAuthorization)
        reply(200, {
          data: await tasks.releaseNotebookResources({
            projectId: decodeURIComponent(notebookResourcesMatch[1]),
            sessionId: decodeURIComponent(notebookResourcesMatch[2]),
            revision: body.revision,
            confirmation: body.confirmation
          })
        })
        return true
      }
      const sessionArtifactsMatch = url.pathname.match(/^\/api\/v1\/sessions\/([^/]+)\/artifacts$/)
      if (sessionArtifactsMatch && request.method === 'GET') {
        assertExternalAuthorizationCurrent(externalAuthorization)
        reply(200, {
          data: await tasks.listArtifacts(decodeURIComponent(sessionArtifactsMatch[1]))
        })
        return true
      }
      const sessionBranchMatch = url.pathname.match(/^\/api\/v1\/sessions\/([^/]+)\/branch$/)
      if (sessionBranchMatch && request.method === 'PATCH' && tasks.switchSessionBranch) {
        if (!localBearer) {
          reply(403, {
            error: {
              code: 'forbidden',
              message: 'Session branch switching requires a local CLI or MCP connection.'
            }
          })
          return true
        }
        const body = (await readJsonBody(
          request,
          response,
          requestBodyBudgetRegistry,
          requestBodyClientId
        )) as Omit<SwitchSessionBranchRequest, 'sessionId'> & { sessionId?: string }
        const sessionId = decodeURIComponent(sessionBranchMatch[1])
        if (body.sessionId !== undefined && body.sessionId !== sessionId) {
          throw new TaskApiError('invalid_request', 'Session ID does not match the URL.')
        }
        assertExternalAuthorizationCurrent(externalAuthorization)
        reply(200, {
          data: await tasks.switchSessionBranch({ ...body, sessionId })
        })
        return true
      }
      const sessionConfigMatch = url.pathname.match(/^\/api\/v1\/sessions\/([^/]+)\/config$/)
      if (sessionConfigMatch && request.method === 'GET' && tasks.getSessionConfiguration) {
        assertExternalAuthorizationCurrent(externalAuthorization)
        reply(200, {
          data: await tasks.getSessionConfiguration(
            decodeURIComponent(sessionConfigMatch[1]),
            url.searchParams.get('project') ?? undefined
          )
        })
        return true
      }
      if (sessionConfigMatch && request.method === 'PATCH' && tasks.updateSessionConfiguration) {
        const body = (await readJsonBody(
          request,
          response,
          requestBodyBudgetRegistry,
          requestBodyClientId
        )) as UpdateSessionConfigurationRequest
        assertExternalAuthorizationCurrent(externalAuthorization)
        reply(200, {
          data: await tasks.updateSessionConfiguration(
            decodeURIComponent(sessionConfigMatch[1]),
            body
          )
        })
        return true
      }
      const sessionUrlMatch = url.pathname.match(/^\/api\/v1\/sessions\/([^/]+)\/url$/)
      if (sessionUrlMatch && request.method === 'GET' && typeof tasks.getSession === 'function') {
        assertExternalAuthorizationCurrent(externalAuthorization)
        const projectId = url.searchParams.get('projectId')
        if (!projectId)
          throw new TaskApiError('invalid_request', 'Project ID is required for a Session URL.')
        const sessionId = decodeURIComponent(sessionUrlMatch[1])
        const target = await resolveSessionBrowserTarget(tasks, localOrigin, projectId, sessionId)
        reply(200, {
          data: {
            projectId,
            sessionId: target.sessionId,
            url: target.url.toString(),
            access: 'local',
            requiresLogin: true
          }
        })
        return true
      }
      const sessionMatch = url.pathname.match(/^\/api\/v1\/sessions\/([^/]+)$/)
      if (sessionMatch && request.method === 'GET') {
        assertExternalAuthorizationCurrent(externalAuthorization)
        reply(200, {
          data: await tasks.getSession(
            decodeURIComponent(sessionMatch[1]),
            url.searchParams.get('project') ?? undefined
          )
        })
        return true
      }
      const sessionArchiveMatch = url.pathname.match(/^\/api\/v1\/sessions\/([^/]+)\/archive$/)
      if (sessionArchiveMatch && request.method === 'PATCH' && tasks.updateSessionArchive) {
        const body = (await readJsonBody(
          request,
          response,
          requestBodyBudgetRegistry,
          requestBodyClientId
        )) as Record<string, unknown>
        assertExternalAuthorizationCurrent(externalAuthorization)
        reply(200, {
          data: await tasks.updateSessionArchive({
            projectId: body.projectId as string,
            sessionId: decodeURIComponent(sessionArchiveMatch[1]),
            archived: body.archived as boolean,
            expectedRevision: body.expectedRevision as number
          })
        })
        return true
      }
      const artifactMatch = url.pathname.match(/^\/api\/v1\/artifacts\/([^/]+)\/content$/)
      if (artifactMatch && (request.method === 'GET' || request.method === 'HEAD')) {
        assertExternalAuthorizationCurrent(externalAuthorization)
        const artifactId = decodeURIComponent(artifactMatch[1])
        const inline = url.searchParams.get('disposition') === 'inline'
        const versionParam = url.searchParams.get('version')
        let versionNumber: number | undefined
        if (inline && versionParam !== null) {
          versionNumber = Number(versionParam)
          if (
            !/^\d+$/u.test(versionParam) ||
            !Number.isSafeInteger(versionNumber) ||
            versionNumber < 1
          ) {
            throw new TaskApiError(
              'invalid_request',
              'Artifact version must be a positive integer.'
            )
          }
        }
        // Scoped browser reads must not change the default Task artifact download contract.
        const artifact = inline
          ? await tasks.acquireArtifact(
              artifactId,
              versionNumber === undefined ? {} : { versionNumber }
            )
          : await tasks.acquireArtifact(artifactId)
        try {
          await streamPreviewResource(
            request,
            response,
            fetchPreview,
            artifact.url,
            externalAuthorization,
            artifactContentResponseOverrides(artifact, url.searchParams.get('disposition'))
          )
        } finally {
          await artifact.release()
        }
        return true
      }
    } catch (error) {
      log.warn('task http request rejected', {
        method: request.method,
        surface: callerContext.surface,
        location: callerContext.location,
        ...diagnosticErrorFields(error)
      })
      taskError(
        response,
        externalAuthorization && !externalAuthorization.isCurrent()
          ? new ExternalAuthorizationExpiredError()
          : error
      )
      return true
    }
    return false
  })

const serveStatic = async (
  request: IncomingMessage,
  response: ServerResponse,
  staticRoot: string,
  pathname: string,
  readPackedAsset: ReturnType<typeof createPackedWebAssetReader>
): Promise<void> => {
  const root = resolve(staticRoot)
  const requested = pathname === '/' ? 'index.html' : decodeURIComponent(pathname.slice(1))
  let filePath = resolve(root, requested)
  if (filePath !== root && !filePath.startsWith(`${root}${sep}`)) {
    response.writeHead(404).end()
    return
  }

  try {
    const packed = await readPackedAsset(filePath)
    if (packed === undefined) {
      try {
        if (!(await stat(filePath)).isFile()) throw new Error('Not a file')
      } catch {
        filePath = resolve(root, 'index.html')
      }
    }
    const content = packed ?? (await readFile(filePath))
    const extension = extname(filePath).toLowerCase()
    const canCompress =
      content.byteLength >= MIN_GZIP_BYTES && COMPRESSIBLE_EXTENSIONS.has(extension)
    const acceptsGzip = /\bgzip\b/i.test(String(request.headers['accept-encoding'] ?? ''))
    const body = canCompress && acceptsGzip ? await gzipAsync(content) : content
    response.writeHead(200, {
      ...STATIC_RESPONSE_SECURITY_HEADERS,
      'content-type': MIME_TYPES[extension] ?? 'application/octet-stream',
      'content-length': String(body.byteLength),
      'cache-control': filePath.endsWith('index.html') ? 'no-store' : 'public, max-age=31536000',
      'x-content-type-options': 'nosniff',
      ...(canCompress ? { vary: 'Accept-Encoding' } : {}),
      ...(body !== content ? { 'content-encoding': 'gzip' } : {})
    })
    response.end(request.method === 'HEAD' ? undefined : body)
  } catch {
    const message = 'Web UI is not built. Run npm run build:web first.'
    response.writeHead(503, {
      ...STATIC_RESPONSE_SECURITY_HEADERS,
      'content-type': 'text/plain; charset=utf-8',
      'content-length': String(Buffer.byteLength(message))
    })
    response.end(request.method === 'HEAD' ? undefined : message)
  }
}

const startWebHttpServer = async (options: WebServerOptions): Promise<RunningWebServer> => {
  const browserSession = randomBytes(32).toString('base64url')
  let pendingLogin: { ticket: string; expires: number } | undefined
  const builtinBrowserLogins = new Map<string, { expires: number; location: string }>()
  const isBuiltinBrowserListener = (request: IncomingMessage, url: URL): boolean =>
    request.socket.localPort === port &&
    request.socket.localAddress === localHost &&
    (request.socket.remoteAddress === '127.0.0.1' || request.socket.remoteAddress === '::1') &&
    request.headers.host === localAuthority &&
    url.origin === localOrigin
  const issueBuiltinBrowserLogin = (
    target: URL
  ): { url: string; expiresAt: string } | undefined => {
    const now = Date.now()
    for (const [ticket, login] of builtinBrowserLogins) {
      if (login.expires <= now) builtinBrowserLogins.delete(ticket)
    }
    if (builtinBrowserLogins.size >= MAX_PENDING_BUILTIN_BROWSER_LOGINS) return undefined
    const ticket = randomBytes(32).toString('base64url')
    const expires = now + BUILTIN_BROWSER_LOGIN_TTL_MS
    builtinBrowserLogins.set(ticket, { expires, location: `${target.pathname}${target.search}` })
    const url = new URL('/browser-login', target.origin)
    url.searchParams.set('ticket', ticket)
    return { url: url.toString(), expiresAt: new Date(expires).toISOString() }
  }
  const openLoginBrowser =
    options.openLoginBrowser ??
    (async (url: string) => {
      const [program, args]: [string, string[]] =
        process.platform === 'darwin'
          ? ['open', [url]]
          : process.platform === 'win32'
            ? ['rundll32.exe', ['url.dll,FileProtocolHandler', url]]
            : ['xdg-open', [url]]
      await promisify(execFile)(program, args, { timeout: 8000, windowsHide: true })
    })

  const readPackedAsset = createPackedWebAssetReader(options.staticRoot)
  const sockets = new Set<WebSocket>()
  const outboundBudget = createWebSocketFrameBudget()
  const senders = new WeakMap<WebSocket, ReturnType<typeof createWebSocketFrameSender>>()
  const externalSockets = new Map<WebSocket, ExternalWebSocketAccess>()
  const publicEventSockets = new Map<WebSocket, 'legacy' | 'replay'>()
  const internalEventSockets = new Map<WebSocket, 'legacy' | 'replay'>()
  const livenessSockets = new Set<WebSocket>()
  const awaitingPong = new WeakSet<WebSocket>()
  const internalEventStream = new InternalWebEventStream()
  const remoteEventStream = new InternalWebEventStream()
  const publicTaskEventStream = new PublicTaskEventStream()
  // A current remote authorization grants replay only from the first sequence that principal saw.
  // Local Web clients keep the process-wide cursor so remote lifecycle changes never reload them.
  const remoteReplayFloors = new Map<
    string,
    Readonly<{
      internalAfter: number
      publicTaskAfter: number
    }>
  >()
  const replayFloorFor = (
    principalId: string
  ): Readonly<{
    internalAfter: number
    publicTaskAfter: number
  }> => {
    const existing = remoteReplayFloors.get(principalId)
    if (existing) return existing
    const created = {
      internalAfter: remoteEventStream.cursor().latestSequence,
      publicTaskAfter: publicTaskEventStream.cursor().latestSequence
    }
    remoteReplayFloors.set(principalId, created)
    return created
  }
  const commandClient = createApplicationCommandClient()
  const taskIdempotencyRegistry = new TaskIdempotencyRegistry()
  const requestBodyBudgetRegistry = new RequestBodyBudgetRegistry(
    options.requestBodyBudgets ?? {
      perRequestBytes: MAX_RPC_BODY_BYTES,
      perClientInFlightBytes: MAX_CLIENT_IN_FLIGHT_RPC_BODY_BYTES,
      serverInFlightBytes: MAX_SERVER_IN_FLIGHT_RPC_BODY_BYTES
    }
  )
  const browsers = new HostedBrowsers(options.bootstrap.configRoot, options.fetchPreview)
  const webClientLeases = new WebClientLeaseRegistry(
    (clientId, principalId) => {
      try {
        browsers.release(clientId)
        commandClient.releaseClient('web', clientId)
        commandClient.releaseClient('task', clientId)
      } finally {
        if (principalId !== 'local') options.tasks?.releaseRemoteClient?.(clientId)
      }
    },
    options.webClientRetention?.maxClientsPerPrincipal,
    options.webClientRetention?.httpIdleTtlMs
  )
  const browserServer = new WebSocketServer({ noServer: true, maxPayload: 12 * 1024 * 1024 })
  const wsServer = new WebSocketServer({
    noServer: true,
    maxPayload: MAX_WEBSOCKET_INBOUND_BYTES
  })

  const isWebSocketAuthorizationCurrent = (socket: WebSocket): boolean => {
    const authorization = externalSockets.get(socket)
    if (!authorization) return true
    try {
      if (authorization.isCurrent()) return true
    } catch {
      // A failed runtime authorization check is stale by default.
    }
    socket.close(1008, 'Remote access expired')
    return false
  }

  const sendCurrentWebSocketMessage = (socket: WebSocket, message: string): boolean =>
    isWebSocketAuthorizationCurrent(socket) && (senders.get(socket)?.send(message) ?? false)

  const handleRequest = async (
    request: IncomingMessage,
    response: ServerResponse
  ): Promise<void> => {
    let releaseAdmission: (() => void) | undefined
    try {
      if (options.admitMutation && !['GET', 'HEAD', 'OPTIONS'].includes(request.method ?? '')) {
        releaseAdmission = options.admitMutation()
        if (!releaseAdmission) {
          json(response, 503, { error: 'The local service is stopping.' })
          return
        }
      }
      const url = new URL(request.url ?? '/', `http://${request.headers.host ?? '127.0.0.1'}`)
      const builtinBrowserListener = isBuiltinBrowserListener(request, url)
      if (
        request.method === 'GET' &&
        url.pathname === '/browser-login' &&
        request.socket.localAddress === options.host &&
        isLoopbackHost(request.headers.host) &&
        isAllowedOrigin(request)
      ) {
        const ticket = url.searchParams.get('ticket') ?? ''
        const builtinLogin = builtinBrowserLogins.get(ticket)
        if (builtinLogin) {
          const {
            'sec-fetch-mode': mode,
            'sec-fetch-dest': destination,
            'sec-fetch-site': site
          } = request.headers
          const prefetch = /\b(?:prefetch|prerender)\b/i.test(
            `${request.headers['sec-purpose'] ?? ''} ${request.headers.purpose ?? ''}`
          )
          if (
            builtinLogin.expires <= Date.now() ||
            !builtinBrowserListener ||
            url.searchParams.size !== 1 ||
            (mode !== undefined && mode !== 'navigate') ||
            (destination !== undefined && destination !== 'document') ||
            (site !== undefined &&
              !['none', 'same-origin', 'same-site'].some((allowed) => site === allowed)) ||
            prefetch
          ) {
            json(response, 403, { error: 'Browser login is unavailable.' })
            return
          }
          builtinBrowserLogins.delete(ticket)
          persistBuiltinBrowserSession(response, builtinBrowserSession)
          response.writeHead(302, {
            location: builtinLogin.location,
            'cache-control': 'no-store',
            'referrer-policy': 'no-referrer'
          })
          response.end()
          return
        }
        if (
          !pendingLogin ||
          pendingLogin.expires <= Date.now() ||
          url.searchParams.get('ticket') !== pendingLogin.ticket
        ) {
          json(response, 403, { error: 'Browser login has expired.' })
          return
        }
        pendingLogin = undefined
        persistBrowserSession(response, options.token, browserSession)
        response.writeHead(302, {
          location: '/',
          'cache-control': 'no-store',
          'referrer-policy': 'no-referrer'
        })
        response.end()
        return
      }
      const auth =
        request.socket.localAddress === options.host
          ? authenticateRequest(
              request,
              url,
              options.token,
              builtinBrowserListener ? builtinBrowserSession : undefined
            )
          : { ok: false, queryToken: false, localBearer: false }
      let authorized = auth.ok
      let externalAuthorization: ExternalWebAccessAuthorization | undefined
      if (!authorized && options.externalAccess) {
        const decision = await options.externalAccess.authorizeHttp(request, response, url)
        if (decision === 'handled') return
        authorized = typeof decision === 'object'
        if (typeof decision === 'object') {
          externalAuthorization = decision
        }
      }
      if (!authorized || (externalAuthorization && !externalAuthorization.isCurrent())) {
        response.writeHead(401, { 'content-type': 'text/plain; charset=utf-8' })
        response.end('Unauthorized')
        return
      }
      if (url.pathname === '/api/open-local-browser' && request.method === 'POST') {
        if (!auth.localBearer) {
          json(response, 403, { error: 'Local launcher authorization required.' })
          return
        }
        const ticket = randomBytes(32).toString('base64url')
        pendingLogin = { ticket, expires: Date.now() + 60_000 }
        try {
          await openLoginBrowser(
            `http://127.0.0.1:${request.socket.localPort}/browser-login?ticket=${ticket}`
          )
          json(response, 200, { opened: true })
        } catch {
          if (pendingLogin?.ticket === ticket) pendingLogin = undefined
          json(response, 503, { error: 'Could not open the local browser.' })
        }
        return
      }
      if (externalAuthorization) replayFloorFor(externalAuthorization.principalId)
      let clientNonce: string
      try {
        clientNonce = requestClientNonce(request)
      } catch (error) {
        if (error instanceof InvalidWebClientNonceError) {
          json(response, 400, { error: error.message })
          return
        }
        throw error
      }
      const clientId = externalAuthorization
        ? authorizedClientId(externalAuthorization.principalId, clientNonce)
        : clientNonce
      const clientPrincipalId = externalAuthorization
        ? `remote:${externalAuthorization.principalId}`
        : 'local'
      const requestBodyClientId = externalAuthorization?.principalId ?? clientId
      if (!hasValidUrlPathEncoding(url.pathname)) {
        json(response, 400, { error: 'Malformed URL encoding.' })
        return
      }
      if (auth.ok && auth.queryToken && request.method === 'GET' && url.pathname === '/') {
        persistAuthCookie(response, options.token)
        url.searchParams.delete('token')
        response.writeHead(302, { location: `${url.pathname}${url.search}${url.hash}` })
        response.end()
        return
      }

      if (url.pathname === '/film-viewer' && request.method === 'GET') {
        response.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
          'Content-Security-Policy':
            "default-src 'none'; script-src 'unsafe-inline' data: blob:; style-src 'unsafe-inline'; frame-src data: about:; img-src data: blob:; font-src data:; media-src data: blob:; worker-src blob:; connect-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'"
        })
        response.end(filmViewer)
        return
      }

      if (url.pathname === '/api/bootstrap' && request.method === 'GET') {
        const rpcChannels = auth.ok
          ? options.applicationCommands.localWeb
              .commandNames()
              .filter(
                (channel) => options.dictationAvailable === true || !isDictationChannel(channel)
              )
          : options.applicationCommands.remoteWeb.commandNames()
        const restrictedRpcChannels = auth.ok
          ? []
          : options.applicationCommands.remoteWeb.rejectedCommandNames()
        json(response, 200, {
          ...(auth.ok ? options.bootstrap : remoteWebBootstrap(options.bootstrap)),
          webCallerLocation: auth.ok ? 'local' : 'remote',
          draftScope: createHash('sha256')
            .update(options.token)
            .update('\0')
            .update(clientPrincipalId)
            .digest('hex'),
          taskCapabilities: [
            ...(options.tasks
              ? [
                  'permission-prompts-none',
                  'task-artifacts',
                  ...(auth.localBearer && builtinBrowserListener ? ['builtin-browser-login'] : []),
                  ...(auth.localBearer && options.tasks.supportsSessionFilms?.()
                    ? ['session-films']
                    : []),
                  ...(auth.localBearer &&
                  options.tasks.listInteractions &&
                  options.tasks.getInteraction &&
                  options.tasks.respondSessionPlan
                    ? ['task-interactions']
                    : []),
                  ...(auth.localBearer && options.tasks.setRunInteractionMode
                    ? ['task-delegation']
                    : []),
                  ...(auth.localBearer &&
                  options.tasks.listSessionBranches &&
                  options.tasks.listSessionHistory
                    ? ['session-history']
                    : []),
                  ...(auth.localBearer &&
                  options.tasks.listNotebookRuns &&
                  options.tasks.getNotebookRunDetail
                    ? ['notebook-history']
                    : []),
                  ...(auth.localBearer && options.tasks.readNotebookRunOutput
                    ? ['notebook-run-output']
                    : []),
                  ...(auth.localBearer &&
                  options.tasks.getNotebookResources &&
                  options.tasks.releaseNotebookResources
                    ? ['notebook-resource-release']
                    : []),
                  ...(auth.localBearer && options.tasks.respondPermission
                    ? ['task-permissions']
                    : []),
                  ...(auth.localBearer && options.tasks.supportsTaskQuestions?.()
                    ? ['task-questions']
                    : []),
                  ...(auth.localBearer && options.tasks.supportsNotebookContinuation?.()
                    ? ['notebook-continuation']
                    : []),
                  ...(auth.localBearer &&
                  options.tasks.executeNotebook &&
                  options.tasks.getNotebookRun
                    ? ['notebook-execution']
                    : []),
                  ...(options.tasks.doctor ? ['doctor'] : []),
                  ...(!externalAuthorization && options.tasks.bootstrap
                    ? ['runtime-bootstrap', 'agent-setup']
                    : []),
                  ...(auth.localBearer && options.tasks.bootstrap
                    ? ['provider-setup', 'provider-terminal-setup']
                    : []),
                  ...(!externalAuthorization && options.tasks.prepareNotebookEnvironment
                    ? ['notebook-setup']
                    : []),
                  ...(auth.localBearer && options.tasks.supportsRunUploadInputs?.()
                    ? ['run-upload-inputs']
                    : []),
                  ...(auth.localBearer && options.tasks.supportsNotebookRuntimeSelection?.()
                    ? ['notebook-runtime-selection']
                    : []),
                  ...(auth.localBearer && options.tasks.supportsNotebookProtectionSetup?.()
                    ? ['notebook-network-protection-setup']
                    : []),
                  ...(!externalAuthorization &&
                  options.tasks.supportsNotebookEnvironmentOperations?.()
                    ? ['notebook-setup-operations']
                    : []),
                  ...(options.tasks.listRuntimes ? ['list-runtimes'] : []),
                  ...(auth.localBearer &&
                  options.tasks.listComputeHosts &&
                  options.tasks.saveComputeHost &&
                  options.tasks.testComputeHost &&
                  options.tasks.removeComputeHost
                    ? ['compute-hosts']
                    : []),
                  ...(!externalAuthorization && options.tasks.supportsSubmissions?.()
                    ? ['durable-submissions', 'run-otel-traces']
                    : [])
                ]
              : []),
            ...(auth.ok && rpcChannels.includes('sessions:package-operation')
              ? ['agent-package-operations', 'agent-package-fork']
              : []),
            ...(auth.localBearer && rpcChannels.includes('sessions:package-operation')
              ? [
                  'agent-package-import',
                  'agent-package-import-readiness',
                  'agent-sensitive-export-review'
                ]
              : [])
          ],
          rpcProtocolVersion: WEB_RPC_PROTOCOL_VERSION,
          rpcCapabilities: auth.ok ? WEB_RPC_CAPABILITIES : [RUNTIME_PAYLOAD_CAPABILITY],
          rpcChannels,
          eventStream: (auth.ok ? internalEventStream : remoteEventStream).cursor(),
          restrictedRpcChannels
        })
        return
      }

      if (url.pathname === '/api/shutdown' && request.method === 'POST') {
        if (!auth.ok) {
          json(response, 403, { ok: false, error: 'Shutdown is only available locally.' })
          return
        }
        if (!options.onShutdownRequest) {
          json(response, 404, { ok: false, error: 'Shutdown is not available.' })
          return
        }
        const onShutdownRequest = options.onShutdownRequest
        let shutdownScheduled = false
        const scheduleShutdown = (): void => {
          if (shutdownScheduled) return
          shutdownScheduled = true
          setImmediate(onShutdownRequest)
        }
        response.once('finish', scheduleShutdown)
        response.once('close', scheduleShutdown)
        json(response, 202, { ok: true })
        return
      }

      if (
        url.pathname === '/api/v1/session-package/import-readiness' &&
        request.method === 'POST'
      ) {
        if (!auth.localBearer) {
          json(response, 403, {
            error: {
              code: 'forbidden',
              message: 'Checking a local package path requires local CLI or MCP access.'
            }
          })
          return
        }
        if (
          !options.applicationCommands.localWeb
            .commandNames()
            .includes('sessions:package-operation')
        ) {
          json(response, 404, {
            error: { code: 'not_found', message: 'Package import is unavailable.' }
          })
          return
        }
        let body: unknown
        try {
          body = await readJsonBody(
            request,
            response,
            requestBodyBudgetRegistry,
            requestBodyClientId
          )
        } catch (error) {
          const exceeded = error instanceof RequestBodyBudgetExceededError
          json(response, exceeded ? (error.dimension === 'request' ? 413 : 429) : 400, {
            error: {
              code: 'invalid_request',
              message: exceeded ? error.message : 'Expected an absolute .science path.'
            }
          })
          return
        }
        const requestBody = importReadinessRequest.safeParse(body)
        if (!requestBody.success) {
          json(response, 400, {
            error: { code: 'invalid_request', message: 'Expected an absolute .science path.' }
          })
          return
        }
        const sourceReadable = await isReadableSessionPackage(requestBody.data.sourcePath)
        json(response, 200, { data: { profile: options.bootstrap.configRoot, sourceReadable } })
        return
      }

      if (url.pathname.startsWith('/api/v1/')) {
        if (options.tasks) {
          let lease: WebClientLease
          try {
            lease = webClientLeases.acquireHttp(clientPrincipalId, clientNonce, clientId)
          } catch (error) {
            if (!(error instanceof WebClientCapacityExceededError)) throw error
            if (!request.complete) closeRequestAfterResponse(request, response)
            json(response, 429, { error: { code: 'client_busy', message: error.message } })
            return
          }
          const disconnected = (): void => {
            if (!response.writableFinished) lease.release(true)
          }
          response.once('close', disconnected)
          try {
            if (response.destroyed) {
              lease.release(true)
              return
            }
            const external = externalAuthorization
            const authorization = external && {
              ...external,
              isCurrent: () => lease.isCurrent() && external.isCurrent()
            }
            const context = createTaskCallerContext(
              authorization
                ? {
                    clientId,
                    location: 'remote',
                    isAuthorizationCurrent: authorization.isCurrent
                  }
                : {
                    authenticatedLocalBearer: auth.localBearer,
                    isAuthorizationCurrent: lease.isCurrent
                  }
            )
            if (
              await handleTaskApiRequest(
                request,
                response,
                url,
                localOrigin,
                options.tasks,
                context,
                clientPrincipalId,
                requestBodyClientId,
                requestBodyBudgetRegistry,
                taskIdempotencyRegistry,
                issueBuiltinBrowserLogin,
                builtinBrowserListener,
                authorization,
                options.waitUntilTasksReady,
                options.fetchPreview,
                auth.localBearer
              )
            )
              return
            assertExternalAuthorizationCurrent(authorization)
          } finally {
            response.off('close', disconnected)
            lease.release()
          }
        }
        json(response, 404, {
          error: { code: 'not_found', message: 'Task API endpoint not found.' }
        })
        return
      }

      if (url.pathname.startsWith('/rpc/') && request.method === 'POST') {
        const channel = decodeURIComponent(url.pathname.slice('/rpc/'.length))
        if (!isWebRpcChannel(channel)) {
          webRpcError(response, 404, 'method_not_found', 'Web RPC method not found.')
          return
        }
        const dictationPage = isDictationChannel(channel)
          ? request.headers['x-open-science-dictation-page']
          : undefined
        if (
          isDictationChannel(channel) &&
          (options.dictationAvailable !== true ||
            !auth.ok ||
            auth.queryToken ||
            request.headers.authorization ||
            !request.headers.origin ||
            !request.headers.cookie ||
            request.headers.forwarded ||
            request.headers['x-forwarded-for'] ||
            !['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(
              request.socket.remoteAddress ?? ''
            ) ||
            typeof dictationPage !== 'string' ||
            !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(dictationPage))
        ) {
          webRpcError(
            response,
            403,
            'method_not_found',
            `Channel only available from the local app: ${channel}`
          )
          return
        }
        let body: unknown
        try {
          body = await readJsonBody(
            request,
            response,
            requestBodyBudgetRegistry,
            requestBodyClientId,
            typeof dictationPage === 'string'
              ? channel === 'local-models:transcribe'
                ? 2_560_000 + 1024
                : 1024
              : undefined
          )
        } catch (error) {
          if (error instanceof RequestBodyBudgetExceededError) {
            webRpcError(
              response,
              error.dimension === 'request' ? 413 : error.dimension === 'client' ? 429 : 503,
              error.dimension === 'request' ? 'invalid_request' : 'handler_error',
              error.message
            )
            return
          }
          webRpcError(
            response,
            400,
            'invalid_request',
            error instanceof SyntaxError
              ? 'Request body must be valid JSON.'
              : 'Failed to read request body.'
          )
          return
        }
        if (
          body &&
          typeof body === 'object' &&
          'protocolVersion' in body &&
          body.protocolVersion !== WEB_RPC_PROTOCOL_VERSION
        ) {
          webRpcError(
            response,
            426,
            'invalid_request',
            `Unsupported Web RPC protocol version. Expected ${WEB_RPC_PROTOCOL_VERSION}.`
          )
          return
        }
        const parsed = webRpcRequestSchema.safeParse(body)
        if (!parsed.success) {
          webRpcError(
            response,
            400,
            'invalid_request',
            'Request does not match the Web RPC schema.'
          )
          return
        }
        if (
          typeof dictationPage === 'string' &&
          (parsed.data.transfer || parsed.data.acceptPayload)
        ) {
          webRpcError(response, 400, 'invalid_request', 'Voice input requires an inline request.')
          return
        }
        if (!auth.ok && REMOTE_LOCAL_ONLY_RPC_CHANNELS.has(channel)) {
          webRpcError(
            response,
            403,
            'method_not_found',
            `Channel only available from the local app: ${channel}`
          )
          return
        }
        const operation = parsed.data.args[0] as
          { action?: unknown; transferId?: unknown; source?: unknown } | null | undefined
        if (
          auth.localBearer &&
          (/^(?:caseAttachments|packageAttachments):/.test(channel) ||
            (channel === 'preview-resources:acquire' &&
              operation?.source === 'packageAttachment') ||
            (channel === 'sessions:package-operation' &&
              typeof operation?.action === 'string' &&
              /^(?:inspect|read|update|delete)-attachment/.test(operation.action)) ||
            (channel.startsWith('uploads:') &&
              typeof operation?.transferId === 'string' &&
              operation.transferId.startsWith('pkg-')))
        ) {
          webRpcError(
            response,
            403,
            'method_not_found',
            'Attachment interactions are only available in the app.'
          )
          return
        }
        let clientLease: WebClientLease
        try {
          clientLease = webClientLeases.acquireHttp(clientPrincipalId, clientNonce, clientId)
        } catch (error) {
          if (error instanceof WebClientCapacityExceededError) {
            webRpcError(response, 429, 'handler_error', error.message)
            return
          }
          throw error
        }
        const releaseDisconnectedClient = (): void => clientLease.release(true)
        request.once('aborted', releaseDisconnectedClient)
        response.once('close', releaseDisconnectedClient)
        const callerContext =
          channel === 'sessions:package-operation' &&
          (operation?.action === 'respond-export-review' ||
            operation?.action === 'lookup-agent-operation')
            ? createTaskCallerContext({
                clientId,
                location: externalAuthorization ? 'remote' : 'local',
                authenticatedLocalBearer: auth.localBearer,
                isAuthorizationCurrent: () =>
                  clientLease.isCurrent() && (externalAuthorization?.isCurrent() ?? true)
              })
            : createWebCallerContext(clientId, {
                ...(typeof dictationPage === 'string' && {
                  dictationPage,
                  isAuthorizationCurrent: clientLease.isCurrent
                }),
                authorities:
                  auth.localBearer &&
                  (channel === 'sessions:import-package' ||
                    channel === 'sessions:package-operation')
                    ? ['import-local-package-path']
                    : auth.ok &&
                        channel === 'literature:search-source' &&
                        hasBrowserSession(request, browserSession)
                      ? ['manual-literature-search']
                      : [],
                ...(externalAuthorization
                  ? {
                      location: 'remote' as const,
                      authorities: [
                        ...(externalAuthorization.kind === 'authorized-pairing-manager'
                          ? (['manage-remote-pairing'] as const)
                          : []),
                        ...(channel === 'literature:search-source' &&
                        externalAuthorization.pairedBrowser
                          ? (['manual-literature-search'] as const)
                          : [])
                      ],
                      isAuthorizationCurrent: externalAuthorization.isCurrent
                    }
                  : {})
              })
        try {
          assertExternalAuthorizationCurrent(externalAuthorization)
          const dispatcher = auth.ok
            ? options.applicationCommands.localWeb
            : options.applicationCommands.remoteWeb
          const result = await commandClient.invoke(
            dispatcher,
            channel,
            callerContext,
            parsed.data.args,
            parsed.data
          )
          assertExternalAuthorizationCurrent(externalAuthorization)
          if (
            (channel === 'preview-resources:acquire' ||
              channel === 'research-video:acquire-preview') &&
            clientLease.isCurrent()
          )
            browsers.retain(clientId, result as ManagedPreviewResource, clientPrincipalId)
          if (channel === 'preview-resources:release')
            browsers.release(clientId, (parsed.data.args[0] as { resourceId: string }).resourceId)
          json(
            response,
            200,
            {
              protocolVersion: WEB_RPC_PROTOCOL_VERSION,
              ok: true,
              result: result ?? null
            },
            MAX_WEB_RPC_RESPONSE_BYTES
          )
        } catch (error) {
          // A delayed error may carry the same private data as a successful result.
          if (externalAuthorization && !externalAuthorization.isCurrent()) {
            webRpcError(response, 401, 'invalid_request', 'Remote access authorization expired.')
            return
          }
          if (auth.localBearer && channel === 'sessions:import-package') {
            const correlationId = currentDiagnosticCorrelation()
            if (correlationId) response.setHeader('x-correlation-id', correlationId)
          }
          log.warn('web rpc rejected', {
            channel,
            surface: callerContext.surface,
            location: callerContext.location,
            ...diagnosticErrorFields(error)
          })
          if (error instanceof ExternalAuthorizationExpiredError) {
            webRpcError(response, 401, 'invalid_request', error.message)
            return
          }
          if (error instanceof WebRpcResponseBudgetExceededError) {
            webRpcError(response, 500, 'handler_error', error.message)
            return
          }
          if (
            typeof dictationPage === 'string' &&
            error instanceof Error &&
            (error.message === DICTATION_BUSY || error.message === DICTATION_TIMEOUT)
          ) {
            webRpcError(
              response,
              error.message === DICTATION_BUSY ? 409 : 504,
              'handler_error',
              error.message
            )
            return
          }
          const publicError = publicApplicationCommandError(error)
          const status =
            error instanceof ApplicationCommandError ? applicationCommandErrorStatus(error) : 500
          webRpcError(
            response,
            status,
            publicError.code,
            publicError.message,
            publicError.parameters
          )
        } finally {
          request.off('aborted', releaseDisconnectedClient)
          response.off('close', releaseDisconnectedClient)
          clientLease.release()
        }
        return
      }

      if (
        url.pathname.startsWith('/preview/') &&
        (request.method === 'GET' || request.method === 'HEAD')
      ) {
        await streamPreview(request, response, url, options.fetchPreview, externalAuthorization)
        return
      }

      if (request.method === 'GET' || request.method === 'HEAD') {
        await serveStatic(request, response, options.staticRoot, url.pathname, readPackedAsset)
        return
      }

      response.writeHead(404).end()
    } catch (error) {
      if (error instanceof ExternalAuthorizationExpiredError) {
        taskError(response, error)
        return
      }
      json(response, 500, {
        error: INTERNAL_SERVER_ERROR_MESSAGE
      })
    } finally {
      releaseAdmission?.()
      requestBodyBudgetRegistry.release(request)
    }
  }
  const server = createServer((request, response) =>
    runWithDiagnosticCorrelation(() => handleRequest(request, response))
  )
  let externalServer: Server | undefined

  const handleUpgrade = (request: IncomingMessage, socket: Duplex, head: Buffer): void => {
    void (async () => {
      try {
        const url = new URL(request.url ?? '/', `http://${request.headers.host ?? '127.0.0.1'}`)
        const auth =
          request.socket.localAddress === options.host
            ? authenticateRequest(
                request,
                url,
                options.token,
                isBuiltinBrowserListener(request, url) ? builtinBrowserSession : undefined
              )
            : { ok: false, queryToken: false }
        const externalAuthorization =
          !auth.ok && options.externalAccess
            ? await options.externalAccess.authorizeWebSocket(request, url)
            : undefined
        if (
          (!auth.ok && (!externalAuthorization || !externalAuthorization.isCurrent())) ||
          (url.pathname === '/browser' &&
            (!request.headers.origin ||
              !url.searchParams.has('client') ||
              url.searchParams.has('token'))) ||
          !['/events', '/api/v1/events', '/browser'].includes(url.pathname)
        ) {
          socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n')
          socket.destroy()
          return
        }
        try {
          parseClientNonce(url.searchParams.getAll('client'))
        } catch (error) {
          if (!(error instanceof InvalidWebClientNonceError)) throw error
          socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n')
          socket.destroy()
          return
        }
        const server = url.pathname === '/browser' ? browserServer : wsServer
        server.handleUpgrade(request, socket, head, (webSocket) => {
          if (externalAuthorization) {
            externalSockets.set(webSocket, externalAuthorization)
          }
          wsServer.emit('connection', webSocket, request)
        })
      } catch {
        socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n')
        socket.destroy()
      }
    })()
  }
  server.on('upgrade', handleUpgrade)

  // Both sockets use the same authentication, client lease, revocation and shutdown.
  // The browser has its own inbound file budget. Events remain receive-only.
  wsServer.on('connection', (socket, request) => {
    const url = new URL(request.url ?? '/', `http://${request.headers.host ?? '127.0.0.1'}`)
    const clientNonce = parseClientNonce(url.searchParams.getAll('client'))
    const externalAuthorization = externalSockets.get(socket)
    if (externalAuthorization && !externalAuthorization.isCurrent()) {
      externalSockets.delete(socket)
      socket.close(1008, 'Remote access expired')
      return
    }
    const replayFloor = externalAuthorization
      ? replayFloorFor(externalAuthorization.principalId)
      : undefined
    const clientId =
      externalAuthorization === undefined
        ? clientNonce
        : authorizedClientId(externalAuthorization.principalId, clientNonce)
    const clientPrincipalId =
      externalAuthorization === undefined ? 'local' : `remote:${externalAuthorization.principalId}`
    let lease: WebClientLease
    try {
      lease = webClientLeases.acquireSocket(clientPrincipalId, clientNonce, clientId)
    } catch (error) {
      if (error instanceof WebClientCapacityExceededError) {
        externalSockets.delete(socket)
        socket.close(1013, 'Too many active Web clients')
        return
      }
      throw error
    }
    let releaseApprovalPresence: (() => void) | undefined
    socket.on('close', () => {
      sockets.delete(socket)
      externalSockets.delete(socket)
      publicEventSockets.delete(socket)
      internalEventSockets.delete(socket)
      livenessSockets.delete(socket)
      releaseApprovalPresence?.()
      lease.release(url.pathname === '/browser', url.pathname === '/browser')
    })
    // This is a server-to-client event stream. `ws` performs the protocol close for oversized
    // messages before emitting `error`; consuming it here prevents an attacker-triggered exception.
    socket.on('error', () => undefined)
    if (url.pathname === '/browser') {
      // Exclude dedicated browser transports from legacy event broadcasts.
      livenessSockets.add(socket)
      socket.on('pong', () => awaitingPong.delete(socket))
      browsers.connect(
        socket,
        clientPrincipalId,
        clientId,
        () => lease.isCurrent() && isWebSocketAuthorizationCurrent(socket),
        // The socket lease ends on disconnect. Accepted input still belongs
        // to the live tab until client release or principal revocation.
        () => externalAuthorization?.isCurrent() ?? true
      )
      return
    }
    senders.set(
      socket,
      createWebSocketFrameSender(
        socket,
        (failure) => {
          log.warn('web event transport terminated', failure)
        },
        {
          // Preserve the HTTP event stream’s existing framing allowance.
          maxFrameBytes: MAX_WEB_EVENT_FRAME_BYTES,
          socketByteBudget: MAX_WEB_EVENT_FRAME_BYTES,
          budget: outboundBudget,
          isAuthorized: () => isWebSocketAuthorizationCurrent(socket),
          writeTimeoutMs: 30_000
        }
      )
    )
    socket.on('message', () => socket.close(1002, 'Inbound messages are not supported'))
    socket.on('pong', () => awaitingPong.delete(socket))
    if (url.searchParams.get('liveness') === '1') livenessSockets.add(socket)
    if (url.pathname === '/api/v1/events') {
      const requestedProtocol = url.searchParams.get('eventProtocol')
      if (requestedProtocol === null) {
        publicEventSockets.set(socket, 'legacy')
      } else if (requestedProtocol !== String(TASK_EVENT_STREAM_PROTOCOL_VERSION)) {
        socket.close(1002, 'Unsupported event stream protocol')
        return
      } else {
        publicEventSockets.set(socket, 'replay')
        const streamId = url.searchParams.get('stream')
        const afterValue = url.searchParams.get('after')
        const messages =
          streamId === null && afterValue === null
            ? [publicTaskEventStream.ready()]
            : publicTaskEventStream.resume(
                {
                  streamId: streamId ?? '',
                  after: afterValue === null ? Number.NaN : Number(afterValue)
                },
                replayFloor?.publicTaskAfter
              )
        for (const message of messages) {
          if (!sendCurrentWebSocketMessage(socket, message)) break
        }
      }
    } else {
      const stream = externalAuthorization ? remoteEventStream : internalEventStream
      const requestedProtocol = url.searchParams.get('eventProtocol')
      // A page loaded before this server upgrade has no cursor query. Keep it live-only until its
      // next reload instead of breaking an already-open Web surface.
      if (requestedProtocol === null) {
        internalEventSockets.set(socket, 'legacy')
      } else if (requestedProtocol !== String(WEB_EVENT_STREAM_PROTOCOL_VERSION)) {
        // Old pages already request a reload on a resync frame or a newer protocol version.
        sendCurrentWebSocketMessage(
          socket,
          JSON.stringify({
            kind: 'resync-required',
            ...stream.cursor(),
            reason: 'stream-changed'
          })
        )
        socket.close(1002, 'Unsupported event stream protocol')
        return
      } else {
        internalEventSockets.set(socket, 'replay')
        const streamId = url.searchParams.get('stream') ?? ''
        const afterValue = url.searchParams.get('after')
        const after = afterValue === null ? Number.NaN : Number(afterValue)
        for (const message of stream.resume({ streamId, after }, replayFloor?.internalAfter)) {
          if (!sendCurrentWebSocketMessage(socket, message)) break
        }
      }
      const permissions = !livenessSockets.has(socket)
      const localCredentials = !externalAuthorization && url.searchParams.get('credentials') === '1'
      if (permissions || localCredentials)
        releaseApprovalPresence = options.permissionApprovalPresence?.acquire(
          permissions,
          localCredentials
        )
    }
    if (socket.readyState === WebSocket.OPEN) sockets.add(socket)
  })

  const removeBroadcastSink = options.applicationEvents.subscribe((event) => {
    const projection = projectWebRendererEvent(event)
    const publicMessages = projectPublicTaskEvents(event, (sessionId, promptMessageId) =>
      options.tasks?.resolveActiveRun?.(sessionId, promptMessageId)
    ).map((projection) => publicTaskEventStream.publish(projection))
    const payloadJson = projection ? serializeWebEventPayload(projection) : undefined
    const replayInternalMessage = projection
      ? internalEventStream.publish(projection, payloadJson)
      : undefined
    let remoteProjection =
      projection && remoteEventChannels.has(projection.channel) ? projection : undefined
    if (
      remoteProjection &&
      event.channel === 'sessions:package-operation-changed' &&
      (event.payload.packageAttachmentDraft || event.payload.summary?.packageAttachments)
    ) {
      remoteProjection = {
        ...remoteProjection,
        payload: {
          ...event.payload,
          packageAttachmentDraft: undefined,
          summary: event.payload.summary
            ? { ...event.payload.summary, packageAttachments: undefined }
            : undefined
        }
      }
    }
    const remoteReplay = remoteProjection
      ? remoteEventStream.publish(
          remoteProjection,
          remoteProjection === projection ? payloadJson : undefined
        )
      : undefined
    // Legacy sockets cannot hydrate invalidations. Encode their live-only message on demand.
    const legacyMessages = new Map<typeof projection, string | null>()
    for (const socket of sockets) {
      if (publicEventSockets.has(socket)) {
        for (const publicMessage of publicMessages) {
          if (!sendCurrentWebSocketMessage(socket, publicMessage)) break
        }
      } else if (internalEventSockets.get(socket) === 'replay') {
        const message = externalSockets.has(socket) ? remoteReplay : replayInternalMessage
        if (message) sendCurrentWebSocketMessage(socket, message)
      } else {
        const socketProjection = externalSockets.has(socket) ? remoteProjection : projection
        if (!socketProjection) continue
        let legacyMessage = legacyMessages.get(socketProjection)
        if (legacyMessage === undefined) {
          legacyMessage =
            projectSessionEventPayload(socketProjection) === socketProjection.payload
              ? JSON.stringify(socketProjection)
              : null
          legacyMessages.set(socketProjection, legacyMessage)
        }
        if (legacyMessage === null) {
          socket.close(1002, 'Reload to receive large Session updates')
          continue
        }
        sendCurrentWebSocketMessage(socket, legacyMessage)
      }
    }
  })
  const removeTaskProgressSink = options.tasks?.subscribeProgress((event) => {
    const message = publicTaskEventStream.publish(projectPublicTaskProgressEvent(event))
    for (const socket of publicEventSockets.keys()) {
      sendCurrentWebSocketMessage(socket, message)
    }
  })

  try {
    await new Promise<void>((resolveListening, reject) => {
      server.once('error', reject)
      server.listen(options.port, options.host, () => {
        server.off('error', reject)
        resolveListening()
      })
    })
  } catch (error) {
    taskIdempotencyRegistry.clear()
    removeBroadcastSink()
    removeTaskProgressSink?.()
    try {
      webClientLeases.dispose()
    } finally {
      commandClient.dispose()
    }
    throw error
  }

  const address = server.address()
  const port = typeof address === 'object' && address ? address.port : options.port
  const builtinBrowserSession = { port, secret: randomBytes(32).toString('base64url') }
  const localHost = typeof address === 'object' && address ? address.address : options.host
  const localUrl = new URL(
    `http://${localHost.includes(':') ? `[${localHost}]` : localHost}:${port}`
  )
  const localOrigin = localUrl.origin
  const localAuthority = localUrl.host
  const eventHeartbeatInterval = setInterval(() => {
    const publicHeartbeat = JSON.stringify({
      type: 'connection.heartbeat',
      data: { timestamp: Date.now() }
    })
    const remoteHeartbeat = remoteEventStream.heartbeat()
    const internalHeartbeat = internalEventStream.heartbeat()
    for (const socket of livenessSockets) {
      if (socket.readyState !== WebSocket.OPEN) continue
      if (!isWebSocketAuthorizationCurrent(socket)) continue
      if (awaitingPong.has(socket)) {
        socket.terminate()
        continue
      }
      awaitingPong.add(socket)
      socket.ping()
      if (publicEventSockets.has(socket)) sendCurrentWebSocketMessage(socket, publicHeartbeat)
      else if (internalEventSockets.has(socket)) {
        sendCurrentWebSocketMessage(
          socket,
          externalSockets.has(socket) ? remoteHeartbeat : internalHeartbeat
        )
      }
    }
  }, options.eventHeartbeatIntervalMs ?? DEFAULT_EVENT_HEARTBEAT_INTERVAL_MS)

  return {
    port,
    listenExternal: async (host, requestedPort) => {
      if (externalServer) throw new Error('External listener is already running.')
      const listener = createServer((request, response) =>
        runWithDiagnosticCorrelation(() => handleRequest(request, response))
      )
      listener.on('upgrade', handleUpgrade)
      try {
        await new Promise<void>((resolve, reject) => {
          listener.once('error', reject)
          listener.listen(requestedPort, host, () => {
            listener.off('error', reject)
            resolve()
          })
        })
      } catch (error) {
        listener.close()
        throw error
      }
      externalServer = listener
      const address = listener.address()
      return typeof address === 'object' && address ? address.port : requestedPort
    },
    stopExternal: async () => {
      const listener = externalServer
      externalServer = undefined
      if (!listener) return
      listener.closeAllConnections()
      await new Promise<void>((resolve) => listener.close(() => resolve()))
    },
    closeExternalConnections: (principalId) => {
      browsers.revoke(principalId)
      if (principalId === undefined) remoteReplayFloors.clear()
      else remoteReplayFloors.delete(principalId)
      for (const [socket, authorization] of externalSockets) {
        if (principalId === undefined || authorization.principalId === principalId) {
          socket.close(1008, 'Remote access revoked')
        }
      }
    },
    close: async () => {
      const listener = externalServer
      externalServer = undefined
      if (listener) {
        listener.closeAllConnections()
        await new Promise<void>((resolve) => listener.close(() => resolve()))
      }
      taskIdempotencyRegistry.clear()
      remoteReplayFloors.clear()
      clearInterval(eventHeartbeatInterval)
      removeBroadcastSink()
      removeTaskProgressSink?.()
      for (const socket of sockets) socket.close()
      for (const socket of browserServer.clients) socket.close()
      browserServer.close()
      await browsers.close()
      wsServer.close()
      // Stop accepting connections before force-closing handlers that ignore caller cancellation.
      const closePromise = new Promise<void>((resolveClose) => server.close(() => resolveClose()))
      let cleanupError: unknown
      try {
        webClientLeases.dispose()
      } catch (error) {
        cleanupError = error
      } finally {
        try {
          commandClient.dispose()
        } catch (error) {
          cleanupError = cleanupError
            ? new AggregateError([cleanupError, error], 'Web command client cleanup failed.')
            : error
        }
      }
      await runtimePayloadTransfers.settleReleased()
      server.closeAllConnections()
      await closePromise
      if (cleanupError) throw cleanupError
    }
  }
}

export { startWebHttpServer }
