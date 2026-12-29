import { WEB_MCP_SERVER_NAME, type WebMcpHandler } from '../web/mcp-server'
import type { McpServer } from '@agentclientprotocol/sdk'

import type { SideChatSendMessageRequest, SideChatSendMessageResult } from '../../shared/side-chat'
import type { ShellRuntimeBinding } from '../../shared/notebook'
import { SCHEDULE_MCP_NAME } from '../../shared/session-schedules'
import type { AgentFramework } from '../agent-framework'
import {
  appMcpToolIdentities,
  canonicalAppMcpServerName,
  modelFacingAppMcpServerName
} from '../agent-framework/app-mcp-names'
import {
  ARTIFACT_MCP_SERVER_NAME,
  createArtifactMcpServerConfig,
  type ArtifactMcpEnvironment
} from '../artifacts/mcp-server'
import { IMAGE_MCP_SERVER_NAME, createImageMcpServerConfig } from '../image-model/mcp-server'
import { getArtifactCurrentRunFilePath } from '../artifacts/repository'
import { createLogger, diagnosticErrorFields } from '@aipoch/diagnostics/node'
import type { LiteratureLibraryMcpHandler } from '../literature/library-mcp-server'
import { LITERATURE_LIBRARY_MCP_SERVER_NAME } from '../literature/library-mcp-contract'
import { LITERATURE_MCP_SERVER_NAME, type LiteratureMcpHandler } from '../literature/mcp-contract'
import {
  NOTEBOOK_MCP_SERVER_NAME,
  NOTEBOOK_RPC_TOOLS,
  createNotebookMcpServerConfig,
  type NotebookMcpEnvironment,
  type NotebookRpcConnection
} from '../notebook/mcp-server'
import type { DelegateSessionContext } from './delegate-session-context'
import {
  SKILL_IMPORT_MCP_SERVER_NAME,
  createSkillImportMcpServerConfig,
  type SkillImportMcpEnvironment,
  type SkillImportRpcConnection
} from '../skills/mcp-server'
import { isOwnedSkillRuntimeAcpServer } from '../skills/runtime-mcp-config'
import {
  SKILL_RUNTIME_MCP_SERVER_NAME,
  LOAD_SKILL_TOOL_NAME
} from '../skills/runtime-mcp-constants'
import {
  PLAN_MCP_SERVER_NAME,
  createPlanMcpServerConfig,
  type PlanMcpEnvironment
} from '../session-plan/plan-mcp-server'
import {
  HOST_MESSAGE_MCP_SERVER_NAME,
  HOST_SEND_MESSAGE_TOOL_NAME
} from '../side-chat/host-message-mcp-server'
import { PPTX_MCP_SERVER_NAME, type PptxMcpHandler } from '../pptx-edit/mcp-server'
import type { AgentMcpHttpHost, ServerKind } from './mcp-http-host'
import {
  captureShellRuntimeBinding,
  defaultShellRuntimeBinding,
  shellRuntimeAgentContract,
  type ShellRuntimeAgentContract
} from '../notebook/shell-runtime'
import { createCodexBridgeMcpTools, namespaceFor } from '../settings/codex-bridge-tools'
import type { ResponsesNamespacedTool } from '@aipoch/providers/protocol'
import type { ResponsesReplayOwner } from '../settings/responses-transport-contract'
import { notebookExecutionIntent, type NotebookExecutionIntent } from '../notebook/execution-intent'

const log = createLogger('acp')

const CURRENT_PRIMARY_CAPABILITIES = [
  'web',
  'artifacts',
  'images',
  'notebook',
  'skill-import',
  'plan',
  'schedule',
  'literature-library',
  'literature',
  'pptx',
  'host-agents',
  'host-skills',
  'host-frames',
  'host-sessions',
  'host-llm',
  'host-message'
] as const
const NOTEBOOK_CONTROL_RPC_METHODS = [
  'capabilitiesCall',
  'lineageCall',
  'mcpCall',
  'computeCall',
  'agentsCall',
  'skillsCall',
  'framesCall',
  'sessionsCall',
  'currentModelCall',
  'listModelsCall',
  'llmCall',
  'viewImageCall',
  'readPdfPageCall'
] as const

export type SessionCapabilityName = (typeof CURRENT_PRIMARY_CAPABILITIES)[number]

export type SessionCapabilityPolicy = Readonly<{
  role: 'primary' | 'reviewer' | 'side-chat' | 'restricted-inference'
  // Delegation is deliberately explicit and denied for every currently shipped Session. Issue #458
  // can extend this input later without making prompts, identity text, or provider metadata authoritative.
  delegation: 'denied'
}>

export const CURRENT_PRIMARY_SESSION_CAPABILITY_POLICY: SessionCapabilityPolicy = Object.freeze({
  role: 'primary',
  delegation: 'denied'
})

export const REVIEWER_SESSION_CAPABILITY_POLICY: SessionCapabilityPolicy = Object.freeze({
  role: 'reviewer',
  delegation: 'denied'
})

export const SIDE_CHAT_SESSION_CAPABILITY_POLICY: SessionCapabilityPolicy = Object.freeze({
  role: 'side-chat',
  delegation: 'denied'
})

export const policyAllowsSessionCapability = (
  policy: SessionCapabilityPolicy,
  capability: string
): capability is SessionCapabilityName =>
  policy.delegation === 'denied' &&
  ((policy.role === 'primary' &&
    capability !== 'host-message' &&
    (CURRENT_PRIMARY_CAPABILITIES as readonly string[]).includes(capability)) ||
    (policy.role === 'side-chat' && capability === 'host-message'))

export type EffectiveSessionCapabilityDescriptor = Readonly<{
  role: SessionCapabilityPolicy['role']
  delegation: SessionCapabilityPolicy['delegation']
  transport: 'stdio' | 'http' | 'none'
  capabilities: readonly SessionCapabilityName[]
  canonicalMcpServerNames: readonly string[]
  modelFacingMcpServerNames: readonly string[]
  controlRpcMethods: readonly string[]
}>

type SessionCapabilityRoutingIds = Readonly<{
  artifact: string
  notebook: string
  skillImport: string
  plan: string
  sideChat: string
  literature: string
}>

export type SessionCapabilityArtifactOptions = {
  dataRoot: string
  projectId: string
  mcpEntryPath: string
  mcpCommand?: string
  getRpcConnection?: () => Promise<NotebookRpcConnection>
  // A delegated Attempt owns this handoff path. Its runtime may use Artifact tools, but must not
  // create or replace the turn owned by DurableDelegatedWork.
  currentRunFile?: string
  imageMcp?: {
    getPresetId: () => Promise<string | undefined>
  }
}

export type SessionCapabilityNotebookOptions = {
  projectId: string
  mcpEntryPath: string
  mcpCommand?: string
  memoryTools?: boolean
  getRpcConnection?: (binding: {
    sessionId: string
    projectId: string
    memoryTools: boolean
    executionIntent?: NotebookExecutionIntent
    preserveSessionIntent?: boolean
  }) => Promise<NotebookRpcConnection>
  registerSessionAlias?: (aliasSessionId: string, sessionId: string) => void
  releaseSessionCapabilities?: (sessionId: string, capabilityTokens: readonly string[]) => void
  getShellRuntimeBinding?: () => ShellRuntimeBinding | Promise<ShellRuntimeBinding>
}

type SessionSkillImportConnection = SkillImportRpcConnection & { commit?: () => void }

export type SessionCapabilitySkillImportOptions = {
  mcpEntryPath: string
  mcpCommand?: string
  isEnabled?: () => Promise<boolean>
  getRpcConnection: (binding: { sessionId: string }) => Promise<SessionSkillImportConnection>
  registerSessionAlias?: (aliasSessionId: string, sessionId: string) => void
  releaseSessionCapabilities?: (sessionId: string, capabilityTokens: readonly string[]) => void
}

export type SessionCapabilityPlanOptions = {
  mcpEntryPath: string
  mcpCommand?: string
  getRpcConnection: (binding: {
    sessionId: string
    projectId: string
    replaceExisting: false
  }) => Promise<NotebookRpcConnection>
  registerSessionAlias?: (aliasSessionId: string, sessionId: string) => void
}

type BuildSessionCapabilitiesRequest = {
  framework: Pick<AgentFramework, 'id' | 'acceptsStdioMcp'>
  nativeMcpEnabled: boolean
  bridgeMcpAliasesEnabled: boolean
  policy: SessionCapabilityPolicy
  stableAppSessionId?: string
  routingIds: SessionCapabilityRoutingIds
  routingOwner: object
  provisionGeneration: number
  sessionCwd: string
  projectId: string
  memoryEnabled?: boolean
  literatureEnabled: boolean
  setupSessionToken?: string
  wslSetupEnabled: boolean
  // Per-Session delegate isolation for a runtime that hosts several delegated Attempts.
  delegate?: DelegateSessionContext
  onNotebookConnection?: (connection: NotebookRpcConnection) => void
  onSkillImportConnection?: (connection: SessionSkillImportConnection) => void
  onPlanConnection?: (connection: NotebookRpcConnection) => void
}

type SessionCapabilities = Readonly<{
  mcpServers: McpServer[]
  descriptor: EffectiveSessionCapabilityDescriptor
}>

type BuiltSessionCapabilities = SessionCapabilities &
  Readonly<{
    shellRuntime?: ShellRuntimeBinding
    shellRuntimeAgentContract?: ShellRuntimeAgentContract
    bridgeMcpTools?: ResponsesNamespacedTool[]
    bridgeMcpNamespaces?: readonly string[]
  }>

export type ProvisionSessionCapabilitiesRequest = Omit<
  BuildSessionCapabilitiesRequest,
  | 'routingIds'
  | 'routingOwner'
  | 'provisionGeneration'
  | 'onNotebookConnection'
  | 'onSkillImportConnection'
  | 'onPlanConnection'
  | 'literatureEnabled'
  | 'wslSetupEnabled'
> & {
  stableAppSessionId?: string
  literatureEnabled?: boolean
  setupSessionToken?: string
}

export type SessionCapabilityOwnershipFacts = Readonly<{
  ownsStableIdentity: boolean
}>

export type SessionCapabilityProvision = Readonly<{
  mcpServers: McpServer[]
  descriptor: EffectiveSessionCapabilityDescriptor
  shellRuntimeAgentContract?: ShellRuntimeAgentContract
  bridgeMcpTools?: ResponsesNamespacedTool[]
  bridgeMcpNamespaces?: readonly string[]
  registerBridgeMcpSession?: (appSessionId: string, providerSessionId: string) => void
  wslSetup?: true
  includeFrameworkMcpServers: (servers: readonly McpServer[]) => SessionCapabilities
  providerServers?: (servers: McpServer[]) => Promise<McpServer[]>
  prepareCommit?: (appSessionId: string) => Promise<void>
  commit: (appSessionId: string) => void
  release: (ownershipFacts: SessionCapabilityOwnershipFacts) => void | Promise<void>
}>

type CommitSessionCapabilitiesRequest = {
  appSessionId: string
  routingIds: SessionCapabilityRoutingIds
  descriptor: EffectiveSessionCapabilityDescriptor
  shellRuntime?: ShellRuntimeBinding
  notebookRelease?: () => void
  notebookIntent?: NotebookExecutionIntent
  notebookToken?: string
  initialNotebookConnection?: NotebookRpcConnection
  planRelease?: () => void
  capabilityTokens: readonly string[]
}

type RevokeProvisionalSessionCapabilitiesRequest = {
  routingIds: readonly (string | undefined)[]
  usedHttpTransport: boolean
  notebookSessionId?: string
  notebookRelease?: () => void
  skillImportRelease?: () => void
  planRelease?: () => void
  ownsStableIdentity: boolean
  capabilityTokens: readonly string[]
}

type SessionCapabilityOwnerOptions = {
  registerBridgeMcpSession?: (
    sessionId: string,
    tools: ResponsesNamespacedTool[],
    namespaces: readonly string[],
    owner?: ResponsesReplayOwner
  ) => void
  unregisterBridgeMcpSession?: (sessionId: string) => boolean | undefined
  artifacts?: SessionCapabilityArtifactOptions
  notebook?: SessionCapabilityNotebookOptions
  skillImport?: SessionCapabilitySkillImportOptions
  plan?: SessionCapabilityPlanOptions
  sideChat?: Readonly<{
    sendMessage: (
      routingId: string,
      request: SideChatSendMessageRequest
    ) => Promise<SideChatSendMessageResult>
  }>
  web?: Readonly<{
    handlerFor: (sessionId: string, projectId: string) => WebMcpHandler
    cancelSession?: (sessionId: string) => void
  }>
  literature?: Readonly<{
    isEnabled: (appSessionId: string, projectId: string) => Promise<boolean>
    handlerFor: (appSessionId: string, projectId: string) => LiteratureMcpHandler
  }>
  library?: Readonly<{
    handlerFor: (
      appSessionId: string,
      projectId: string,
      workspaceCwd: string
    ) => LiteratureLibraryMcpHandler
  }>
  pptx?: Readonly<{
    handlerFor: (appSessionId: string, projectId: string) => PptxMcpHandler
  }>
  mcpHttpHost?: AgentMcpHttpHost
  schedules?: import('../schedules/mcp').ScheduleMcp
  wslSetupSessions?: Readonly<{
    authorizeToken(token: unknown): boolean
    bind(token: string, sessionId: string): Promise<void>
    commitBinding?(token: string, sessionId: string): void
    rollbackBinding?(token: string, sessionId: string): Promise<void>
    isBound(sessionId: string): Promise<boolean>
    forget?(sessionId: string): Promise<void>
  }>
}

const freezeDescriptor = (
  descriptor: Omit<
    EffectiveSessionCapabilityDescriptor,
    'capabilities' | 'canonicalMcpServerNames' | 'modelFacingMcpServerNames' | 'controlRpcMethods'
  > & {
    capabilities: SessionCapabilityName[]
    canonicalMcpServerNames: string[]
    modelFacingMcpServerNames: string[]
    controlRpcMethods: string[]
  }
): EffectiveSessionCapabilityDescriptor =>
  Object.freeze({
    ...descriptor,
    capabilities: Object.freeze([...descriptor.capabilities]),
    canonicalMcpServerNames: Object.freeze([...descriptor.canonicalMcpServerNames]),
    modelFacingMcpServerNames: Object.freeze([...descriptor.modelFacingMcpServerNames]),
    controlRpcMethods: Object.freeze([...descriptor.controlRpcMethods])
  })

const safeLogError = (message: string, fields: Record<string, unknown>): void => {
  try {
    log.error(message, fields)
  } catch {
    /* cleanup must not be interrupted by diagnostics */
  }
}

type CommittedSessionToolRoutes = {
  restoreSessionToolRoutes?: (() => void)[]
  restoreNotebookRoute?: () => void
  restoreSkillImportRoute?: () => void
}

export class AcpSessionCapabilityOwner {
  // Concrete credentials prove cleanup ownership across independent runtime instances.
  private imagePresetId: string | undefined
  private readonly sessionCapabilityTokens = new Map<string, readonly string[]>()
  private readonly artifactRoutingIds = new Map<string, string>()
  private readonly notebookRoutingIds = new Map<string, string>()
  private readonly notebookCapabilityReleases = new Map<string, () => void>()
  private readonly notebookIntents = new Map<string, NotebookExecutionIntent>()
  private readonly notebookTokens = new Map<string, string>()
  private readonly initialNotebookConnections = new Map<string, NotebookRpcConnection>()
  // Delegated Attempts sharing one framework runtime keep their notebook route and artifact
  // handoff per provider Session. Committed alongside the capability so refreshes keep using them.
  private readonly delegateContexts = new Map<string, DelegateSessionContext>()
  private readonly skillImportRoutingIds = new Map<string, string>()
  private readonly skillImportCapabilityReleases = new Map<string, () => void>()
  private readonly planRoutingIds = new Map<string, string>()
  private readonly planCapabilityReleases = new Map<string, () => void>()
  private readonly sideChatRoutingIds = new Map<string, string>()
  private readonly mcpServers = new Map<
    string,
    CommittedSessionToolRoutes & {
      servers: readonly McpServer[]
      restoreScheduleRoute?: () => void
      restoreWebRoute?: () => void
    }
  >()
  private readonly webRouteRevisions = new Map<string, string>()
  private readonly literatureRoutingIds = new Map<string, string>()
  private readonly literatureEnabledSessionIds = new Set<string>()
  private readonly descriptors = new Map<string, EffectiveSessionCapabilityDescriptor>()
  private readonly piOwnedSkillServers = new WeakMap<object, McpServer>()
  private readonly skillRuntimeReleases = new Map<string, () => void>()
  private readonly shellRuntimeBindings = new Map<string, ShellRuntimeBinding>()
  private readonly committedSessionIds = new Set<string>()
  private readonly bridgeMcpSessionKeys = new Map<string, string>()
  private readonly provisionalRoutingOwners = new Map<string, object>()
  private provisionalGeneration = 0
  private artifactSessionSequence = 0
  private notebookSessionSequence = 0
  private skillImportSessionSequence = 0
  private planSessionSequence = 0
  private sideChatSessionSequence = 0
  private literatureSessionSequence = 0
  private skillImportEnabled = true

  constructor(private readonly options: SessionCapabilityOwnerOptions) {}

  async provision(
    request: ProvisionSessionCapabilitiesRequest
  ): Promise<SessionCapabilityProvision> {
    const tokenAuthorized = request.setupSessionToken
      ? this.options.wslSetupSessions?.authorizeToken(request.setupSessionToken) === true
      : false
    if (request.setupSessionToken && !tokenAuthorized) {
      throw new Error('WSL_SETUP_SESSION_TOKEN_INVALID')
    }
    const wslSetupEnabled =
      tokenAuthorized ||
      Boolean(
        request.stableAppSessionId &&
        (await this.options.wslSetupSessions?.isBound(request.stableAppSessionId))
      )
    const routingIds = this.createRoutingIds(request.stableAppSessionId)
    const routingOwner = this.trackProvisionalRoutingOwner(routingIds)
    const provisionGeneration = this.provisionalGeneration
    let ownedSkillServer: McpServer | undefined
    let notebookRelease: (() => void) | undefined
    let notebookIntent: NotebookExecutionIntent | undefined
    let notebookToken: string | undefined
    let initialNotebookConnection: NotebookRpcConnection | undefined
    let skillImportConnection: SessionSkillImportConnection | undefined
    let planRelease: (() => void) | undefined
    const capabilityTokens: string[] = []
    let built: BuiltSessionCapabilities
    try {
      built = await this.build({
        framework: request.framework,
        nativeMcpEnabled: request.nativeMcpEnabled,
        bridgeMcpAliasesEnabled: request.bridgeMcpAliasesEnabled,
        policy: request.policy,
        stableAppSessionId: request.stableAppSessionId,
        routingIds,
        routingOwner,
        provisionGeneration,
        sessionCwd: request.sessionCwd,
        projectId: request.projectId,
        memoryEnabled: request.memoryEnabled,
        literatureEnabled: request.literatureEnabled === true,
        setupSessionToken: request.setupSessionToken,
        wslSetupEnabled,
        ...(request.delegate ? { delegate: request.delegate } : {}),
        onNotebookConnection: (connection) => {
          // The RPC owner can rotate the committed token as soon as it issues this one,
          // even if the replacement never reaches commit. The next user dispatch must
          // then acquire a fresh connection rather than activate the old startup lease.
          const sessionId = request.stableAppSessionId
          if (sessionId && this.notebookTokens.get(sessionId) !== connection.token) {
            this.initialNotebookConnections.delete(sessionId)
            const committed = this.mcpServers.get(sessionId)
            if (committed) delete committed.restoreNotebookRoute
          }
          capabilityTokens.push(connection.token)
          notebookRelease = connection.release
          notebookIntent = notebookExecutionIntent(connection)
          notebookToken = connection.token
          initialNotebookConnection = connection
        },
        onSkillImportConnection: (connection) => {
          capabilityTokens.push(connection.token)
          skillImportConnection = connection
        },
        onPlanConnection: (connection) => {
          capabilityTokens.push(connection.token)
          planRelease = connection.release
        }
      })
    } catch (error) {
      const ownsStableIdentity = this.ownsProvisionalRoutingIds(routingIds, routingOwner)
      this.revokeProvisional({
        capabilityTokens,
        routingIds: [
          routingIds.artifact,
          routingIds.notebook,
          routingIds.skillImport,
          routingIds.plan,
          routingIds.sideChat,
          routingIds.literature
        ],
        usedHttpTransport: ownsStableIdentity && this.usesHttpTransport(request),
        notebookSessionId: routingIds.notebook || undefined,
        notebookRelease,
        skillImportRelease: skillImportConnection?.release,
        planRelease,
        ownsStableIdentity
      })
      if (ownsStableIdentity && request.stableAppSessionId) {
        this.restoreCommittedHttpRoutes(
          request.stableAppSessionId,
          request.projectId,
          request.sessionCwd
        )
      }
      this.finishProvisionalRoutingOwner(routingIds, routingOwner)
      throw error
    }
    let terminal = false
    let provisionalCleanupComplete = false
    let preparedSetupSessionId: string | undefined
    let committedDelegateSessionId: string | undefined
    let bridgeMcpSessionKey: string | undefined
    let skillRuntimeRelease: (() => void) | undefined
    let skillRuntimeRoutingId: string | undefined

    return Object.freeze({
      mcpServers: built.mcpServers,
      descriptor: built.descriptor,
      ...(built.shellRuntimeAgentContract
        ? { shellRuntimeAgentContract: built.shellRuntimeAgentContract }
        : {}),
      bridgeMcpTools: built.bridgeMcpTools ?? [],
      bridgeMcpNamespaces: built.bridgeMcpNamespaces ?? [],
      registerBridgeMcpSession: (appSessionId: string, providerSessionId: string): void => {
        if (!request.bridgeMcpAliasesEnabled) return
        const previousProviderSessionId = this.bridgeMcpSessionKeys.get(appSessionId)
        if (previousProviderSessionId && previousProviderSessionId !== providerSessionId) {
          this.options.unregisterBridgeMcpSession?.(previousProviderSessionId)
        }
        bridgeMcpSessionKey = providerSessionId
        this.options.registerBridgeMcpSession?.(
          providerSessionId,
          built.bridgeMcpTools ?? [],
          built.bridgeMcpNamespaces ?? [],
          request.projectId ? { projectId: request.projectId, sessionId: appSessionId } : undefined
        )
        this.bridgeMcpSessionKeys.set(appSessionId, providerSessionId)
      },
      ...(wslSetupEnabled ? { wslSetup: true as const } : {}),
      includeFrameworkMcpServers: (servers: readonly McpServer[]): SessionCapabilities => {
        if (terminal) throw new Error('ACP session capability provision is already finalized.')
        if (servers.length === 0) {
          return Object.freeze({ mcpServers: built.mcpServers, descriptor: built.descriptor })
        }

        if (request.policy.role === 'restricted-inference')
          throw new Error('Restricted inference cannot attach framework MCP servers.')

        const addedNames = servers.map((server) => server.name)
        if (addedNames.some((name) => typeof name !== 'string' || name.length === 0)) {
          throw new Error('Framework MCP servers must have a non-empty name.')
        }
        const skillServer = servers.find((server) => server.name === SKILL_RUNTIME_MCP_SERVER_NAME)
        if (skillServer && isOwnedSkillRuntimeAcpServer(skillServer)) ownedSkillServer = skillServer

        // The Skill loader is a stdio Node process per Session. Whenever the in-process host is
        // available, serve it from there instead: the framework already accepts HTTP MCP servers
        // (the built-in tools use the same host), and no Session tool then needs its own process.
        // Without the host it stays stdio, which only a framework that spawns stdio MCP can use.
        if (ownedSkillServer && servers.includes(ownedSkillServer)) {
          const host = this.options.mcpHttpHost
          if (!host && !request.framework.acceptsStdioMcp) {
            throw new Error('Skill HTTP host is unavailable')
          }
          if (host) {
            const converted = host.registerSkillRuntime(ownedSkillServer)
            skillRuntimeRoutingId = converted.routingId
            skillRuntimeRelease?.()
            skillRuntimeRelease = converted.release
            servers = servers.map((server) =>
              server === ownedSkillServer ? converted.server : server
            )
          }
        }

        const modelFacingNames = [...built.descriptor.modelFacingMcpServerNames, ...addedNames]
        if (new Set(modelFacingNames).size !== modelFacingNames.length) {
          throw new Error('Framework MCP server names must be unique within the Session.')
        }

        const canonicalNames = modelFacingNames.map(canonicalAppMcpServerName)
        if (new Set(canonicalNames).size !== canonicalNames.length) {
          throw new Error('Framework MCP server names must have unique canonical identities.')
        }
        const addedTransports = new Set(
          servers.map((server) => ('command' in server ? ('stdio' as const) : ('http' as const)))
        )
        if (
          addedTransports.size !== 1 ||
          (built.descriptor.transport !== 'none' &&
            !addedTransports.has(built.descriptor.transport))
        ) {
          throw new Error('Framework MCP servers must use the Session capability transport.')
        }
        const [addedTransport] = addedTransports

        built = Object.freeze({
          mcpServers: [...built.mcpServers, ...servers],
          ...(built.shellRuntime ? { shellRuntime: built.shellRuntime } : {}),
          ...(built.shellRuntimeAgentContract
            ? { shellRuntimeAgentContract: built.shellRuntimeAgentContract }
            : {}),
          descriptor: freezeDescriptor({
            ...built.descriptor,
            transport:
              built.descriptor.transport === 'none' ? addedTransport : built.descriptor.transport,
            capabilities: [...built.descriptor.capabilities],
            canonicalMcpServerNames: canonicalNames,
            modelFacingMcpServerNames: modelFacingNames,
            controlRpcMethods: [...built.descriptor.controlRpcMethods]
          })
        })
        return Object.freeze({ mcpServers: built.mcpServers, descriptor: built.descriptor })
      },
      providerServers: async (servers: McpServer[]) => {
        const route = this.options.mcpHttpHost?.desktopTools
        if (!route) return servers
        const desktopServers = servers.filter(
          (server) => canonicalAppMcpServerName(server.name) !== NOTEBOOK_MCP_SERVER_NAME
        )
        await route.admit(request.sessionCwd, desktopServers)
        return []
      },
      prepareCommit: async (appSessionId: string): Promise<void> => {
        if (terminal) throw new Error('ACP session capability provision is already finalized.')
        if (!request.setupSessionToken) return
        await this.options.wslSetupSessions?.bind(request.setupSessionToken, appSessionId)
        if (
          provisionGeneration !== this.provisionalGeneration ||
          !this.ownsProvisionalRoutingIds(routingIds, routingOwner)
        ) {
          if (this.options.wslSetupSessions?.rollbackBinding) {
            await this.options.wslSetupSessions.rollbackBinding(
              request.setupSessionToken,
              appSessionId
            )
          } else {
            await this.options.wslSetupSessions?.forget?.(appSessionId)
          }
          throw new Error('ACP session capability provision was superseded.')
        }
        preparedSetupSessionId = appSessionId
      },
      commit: (appSessionId: string): void => {
        if (terminal) return
        const ownsRoutingIds = this.ownsProvisionalRoutingIds(routingIds, routingOwner)
        if (provisionGeneration !== this.provisionalGeneration) {
          skillRuntimeRelease?.()
          this.revokeProvisional({
            capabilityTokens,
            routingIds: [
              routingIds.artifact,
              routingIds.notebook,
              routingIds.skillImport,
              routingIds.plan,
              routingIds.sideChat,
              routingIds.literature
            ],
            usedHttpTransport: ownsRoutingIds && this.usesHttpTransport(request),
            notebookSessionId: routingIds.notebook || undefined,
            notebookRelease,
            skillImportRelease: skillImportConnection?.release,
            planRelease,
            ownsStableIdentity: ownsRoutingIds
          })
          this.finishProvisionalRoutingOwner(routingIds, routingOwner)
          provisionalCleanupComplete = true
          throw new Error('ACP session capability provision was superseded.')
        }
        if (!ownsRoutingIds) {
          skillRuntimeRelease?.()
          this.revokeProvisional({
            capabilityTokens,
            routingIds: [],
            usedHttpTransport: false,
            notebookSessionId: routingIds.notebook || undefined,
            notebookRelease,
            skillImportRelease: skillImportConnection?.release,
            planRelease,
            ownsStableIdentity: false
          })
          this.finishProvisionalRoutingOwner(routingIds, routingOwner)
          provisionalCleanupComplete = true
          throw new Error('ACP session capability provision was superseded.')
        }
        if (
          built.descriptor.capabilities.includes('web') &&
          this.options.web &&
          this.options.mcpHttpHost
        ) {
          this.options.mcpHttpHost.rebindWeb(
            routingIds.literature,
            this.options.web.handlerFor(appSessionId, request.projectId)
          )
        }
        if (
          built.descriptor.capabilities.includes('literature') &&
          routingIds.literature &&
          routingIds.literature !== appSessionId &&
          this.options.literature &&
          this.options.mcpHttpHost
        ) {
          this.options.mcpHttpHost.registerLiterature(
            routingIds.literature,
            this.options.literature.handlerFor(appSessionId, request.projectId)
          )
        }
        if (
          built.descriptor.capabilities.includes('literature-library') &&
          routingIds.literature &&
          routingIds.literature !== appSessionId &&
          this.options.library &&
          this.options.mcpHttpHost
        ) {
          this.options.mcpHttpHost.registerLiteratureLibrary(
            routingIds.literature,
            this.options.library.handlerFor(appSessionId, request.projectId, request.sessionCwd)
          )
        }
        if (
          built.descriptor.capabilities.includes('pptx') &&
          routingIds.literature &&
          routingIds.literature !== appSessionId &&
          this.options.pptx &&
          this.options.mcpHttpHost
        ) {
          this.options.mcpHttpHost.registerPptx(
            routingIds.literature,
            this.options.pptx.handlerFor(appSessionId, request.projectId)
          )
        }
        if (request.setupSessionToken && preparedSetupSessionId !== appSessionId) {
          throw new Error('WSL setup Session capability was not prepared.')
        }
        if (request.delegate) {
          committedDelegateSessionId = appSessionId
          this.delegateContexts.set(appSessionId, request.delegate)
        }
        this.commit({
          capabilityTokens,
          appSessionId,
          routingIds,
          descriptor: built.descriptor,
          shellRuntime: built.shellRuntime,
          notebookRelease,
          notebookIntent,
          notebookToken,
          initialNotebookConnection,
          planRelease
        })
        if (request.framework.id === 'open-science-agent') {
          const receiptRoutes: Record<ServerKind, string | undefined> = {
            notebook: routingIds.notebook,
            artifact: routingIds.artifact,
            image: routingIds.artifact,
            'skill-import': routingIds.skillImport,
            plan: routingIds.plan,
            'host-message': routingIds.sideChat,
            web: routingIds.literature,
            literature: routingIds.literature,
            library: routingIds.literature,
            schedule: routingIds.literature,
            pptx: routingIds.literature,
            skills: skillRuntimeRoutingId
          }
          for (const kind of Object.keys(receiptRoutes) as ServerKind[]) {
            const routingId = receiptRoutes[kind]
            if (routingId)
              this.options.mcpHttpHost?.registerReceiptScope(
                routingId,
                JSON.stringify([request.projectId, appSessionId, kind]),
                kind
              )
          }
        }
        this.mcpServers.set(appSessionId, {
          servers: Object.freeze([...built.mcpServers]),
          ...this.captureCommittedSessionToolRoutes(request.stableAppSessionId, built.descriptor),
          restoreWebRoute: built.descriptor.capabilities.includes('web')
            ? this.options.mcpHttpHost?.captureWebRoute(routingIds.literature)
            : undefined,
          restoreScheduleRoute: built.descriptor.capabilities.includes('schedule')
            ? this.options.mcpHttpHost?.captureScheduleRoute(routingIds.literature)
            : undefined
        })
        if (ownedSkillServer && isOwnedSkillRuntimeAcpServer(ownedSkillServer)) {
          this.piOwnedSkillServers.set(built.descriptor, ownedSkillServer)
        }
        this.skillRuntimeReleases.get(appSessionId)?.()
        this.skillRuntimeReleases.delete(appSessionId)
        if (skillRuntimeRelease) this.skillRuntimeReleases.set(appSessionId, skillRuntimeRelease)
        if (request.setupSessionToken) {
          this.options.wslSetupSessions?.commitBinding?.(request.setupSessionToken, appSessionId)
        }
        skillImportConnection?.commit?.()
        this.commitSkillImportRelease(appSessionId, skillImportConnection?.release)
        this.finishProvisionalRoutingOwner(routingIds, routingOwner)
        terminal = true
      },
      release: (ownershipFacts: SessionCapabilityOwnershipFacts): void | Promise<void> => {
        if (terminal) return
        skillRuntimeRelease?.()
        if (committedDelegateSessionId) {
          this.delegateContexts.delete(committedDelegateSessionId)
          committedDelegateSessionId = undefined
        }
        terminal = true
        const setupRollback = preparedSetupSessionId
          ? request.setupSessionToken && this.options.wslSetupSessions?.rollbackBinding
            ? this.options.wslSetupSessions.rollbackBinding(
                request.setupSessionToken,
                preparedSetupSessionId
              )
            : this.options.wslSetupSessions?.forget?.(preparedSetupSessionId)
          : undefined
        if (bridgeMcpSessionKey) {
          this.options.unregisterBridgeMcpSession?.(bridgeMcpSessionKey)
          bridgeMcpSessionKey = undefined
        }
        if (provisionalCleanupComplete) return setupRollback
        const ownsStableIdentity =
          ownershipFacts.ownsStableIdentity &&
          this.ownsProvisionalRoutingIds(routingIds, routingOwner)
        this.revokeProvisional({
          capabilityTokens,
          routingIds: [
            routingIds.artifact,
            routingIds.notebook,
            routingIds.skillImport,
            routingIds.plan,
            routingIds.sideChat,
            routingIds.literature
          ],
          usedHttpTransport: ownsStableIdentity && this.usesHttpTransport(request),
          notebookSessionId: routingIds.notebook || undefined,
          notebookRelease,
          skillImportRelease: skillImportConnection?.release,
          planRelease,
          ownsStableIdentity
        })
        if (ownsStableIdentity && request.stableAppSessionId)
          this.restoreCommittedHttpRoutes(
            request.stableAppSessionId,
            request.projectId,
            request.sessionCwd
          )
        this.finishProvisionalRoutingOwner(routingIds, routingOwner)
        return setupRollback
      }
    })
  }

  private hasSharedHttpCapabilities(): boolean {
    const { literature, library, schedules, web } = this.options
    return Boolean(literature || library || schedules || web)
  }

  private usesHttpTransport(request: ProvisionSessionCapabilitiesRequest): boolean {
    return (
      request.policy.role === 'side-chat' ||
      this.sessionToolTransport(request) === 'http' ||
      (this.hasSharedHttpCapabilities() && Boolean(this.options.mcpHttpHost))
    )
  }

  // Built-in tools prefer the backend's in-process HTTP host: one listener serves every Session
  // through its own route token, so no per-Session, per-tool stdio helper process is launched.
  // stdio remains the fallback only when this owner has no HTTP host.
  private sessionToolTransport(request: {
    policy: SessionCapabilityPolicy
    framework: Pick<AgentFramework, 'acceptsStdioMcp'>
  }): EffectiveSessionCapabilityDescriptor['transport'] {
    if (this.options.mcpHttpHost) return 'http'
    if (request.policy.role === 'side-chat') return 'none'
    return request.framework.acceptsStdioMcp ? 'stdio' : 'none'
  }

  private createRoutingIds(stableAppSessionId?: string): SessionCapabilityRoutingIds {
    const usesSharedRoute = this.hasSharedHttpCapabilities()
    if (stableAppSessionId) {
      return Object.freeze({
        artifact: this.options.artifacts ? stableAppSessionId : '',
        notebook: this.options.notebook ? stableAppSessionId : '',
        skillImport: this.options.skillImport ? stableAppSessionId : '',
        plan: this.options.plan ? stableAppSessionId : '',
        sideChat: this.options.sideChat ? stableAppSessionId : '',
        literature: usesSharedRoute ? stableAppSessionId : ''
      })
    }

    const timestamp = Date.now()
    if (this.options.artifacts) this.artifactSessionSequence += 1
    if (this.options.notebook) this.notebookSessionSequence += 1
    if (this.options.skillImport) this.skillImportSessionSequence += 1
    if (this.options.plan) this.planSessionSequence += 1
    if (this.options.sideChat) this.sideChatSessionSequence += 1
    if (usesSharedRoute) this.literatureSessionSequence += 1

    return Object.freeze({
      artifact: this.options.artifacts
        ? `artifact-session-${timestamp}-${this.artifactSessionSequence}`
        : '',
      notebook: this.options.notebook
        ? `notebook-session-${timestamp}-${this.notebookSessionSequence}`
        : '',
      skillImport: this.options.skillImport
        ? `skill-import-session-${timestamp}-${this.skillImportSessionSequence}`
        : '',
      plan: this.options.plan ? `plan-session-${timestamp}-${this.planSessionSequence}` : '',
      sideChat: this.options.sideChat
        ? `side-chat-session-${timestamp}-${this.sideChatSessionSequence}`
        : '',
      literature: usesSharedRoute
        ? `literature-session-${timestamp}-${this.literatureSessionSequence}`
        : ''
    })
  }

  private async build(request: BuildSessionCapabilitiesRequest): Promise<BuiltSessionCapabilities> {
    const transport = this.sessionToolTransport(request)
    const artifactsAllowed =
      policyAllowsSessionCapability(request.policy, 'artifacts') &&
      (request.nativeMcpEnabled || request.bridgeMcpAliasesEnabled) &&
      // A delegated Attempt receives artifact tooling only for its own run file. A shared runtime
      // serves several Attempts at once and has no runtime-wide handoff file.
      (!request.delegate || Boolean(request.delegate.artifactCurrentRunFile))
    const imagePresetId = artifactsAllowed
      ? await this.options.artifacts?.imageMcp?.getPresetId()
      : undefined
    const imagesAllowed =
      artifactsAllowed && Boolean(this.options.artifacts?.imageMcp) && Boolean(imagePresetId)
    const notebookAllowed = policyAllowsSessionCapability(request.policy, 'notebook')
    const shellRuntime =
      notebookAllowed && this.options.notebook
        ? request.wslSetupEnabled
          ? captureShellRuntimeBinding({ kind: 'powershell', version: '5.1' })
          : captureShellRuntimeBinding(
              (await this.options.notebook.getShellRuntimeBinding?.()) ??
                defaultShellRuntimeBinding()
            )
        : undefined
    const skillImportAllowed = policyAllowsSessionCapability(request.policy, 'skill-import')
    const planAllowed = policyAllowsSessionCapability(request.policy, 'plan')
    const hostMessageAllowed = policyAllowsSessionCapability(request.policy, 'host-message')
    const memoryToolsEnabled = this.options.notebook?.memoryTools ?? true
    const webAllowed =
      request.framework.id === 'open-science-agent' &&
      policyAllowsSessionCapability(request.policy, 'web') &&
      Boolean(this.options.web) &&
      Boolean(this.options.mcpHttpHost)
    const literaturePolicyAllows = policyAllowsSessionCapability(request.policy, 'literature')
    const literature = this.options.literature
    const literatureEnabledBySession = this.literatureEnabledSessionIds.has(
      request.routingIds.literature
    )
    const stableAppSessionId = request.stableAppSessionId
    const canReadPersistedLiterature =
      !request.literatureEnabled &&
      !literatureEnabledBySession &&
      literaturePolicyAllows &&
      Boolean(this.options.mcpHttpHost) &&
      Boolean(literature) &&
      Boolean(stableAppSessionId)
    const persistedLiteratureEnabled =
      canReadPersistedLiterature && stableAppSessionId && literature
        ? await literature.isEnabled(stableAppSessionId, request.projectId)
        : false
    const literatureAllowed =
      literaturePolicyAllows &&
      Boolean(literature) &&
      Boolean(this.options.mcpHttpHost) &&
      (request.literatureEnabled || literatureEnabledBySession || persistedLiteratureEnabled)
    const libraryAllowed =
      policyAllowsSessionCapability(request.policy, 'literature-library') &&
      Boolean(this.options.library) &&
      Boolean(this.options.mcpHttpHost)
    const pptxAllowed =
      policyAllowsSessionCapability(request.policy, 'pptx') &&
      Boolean(this.options.pptx) &&
      Boolean(this.options.mcpHttpHost)
    const literatureHandler =
      literatureAllowed && this.options.literature
        ? this.options.literature.handlerFor(request.routingIds.literature, request.projectId)
        : undefined
    const libraryHandler =
      libraryAllowed && this.options.library
        ? this.options.library.handlerFor(
            request.routingIds.literature,
            request.projectId,
            request.sessionCwd
          )
        : undefined

    const servers =
      transport === 'stdio'
        ? await this.buildStdioServers(request, {
            artifacts: artifactsAllowed,
            images: imagesAllowed,
            imagePresetId,
            notebook: notebookAllowed,
            skillImport: skillImportAllowed,
            plan: planAllowed,
            hostMessage: hostMessageAllowed,
            memoryTools: memoryToolsEnabled,
            shellRuntime
          })
        : transport === 'http'
          ? await this.buildHttpServers(request, {
              artifacts: artifactsAllowed,
              images: imagesAllowed,
              imagePresetId,
              notebook: notebookAllowed,
              skillImport: skillImportAllowed,
              plan: planAllowed,
              hostMessage: hostMessageAllowed,
              memoryTools: memoryToolsEnabled,
              shellRuntime
            })
          : []
    if (
      webAllowed &&
      this.options.web &&
      this.options.mcpHttpHost &&
      this.canPublishHttpRoute(request)
    ) {
      const host = this.options.mcpHttpHost
      const { token } = await host.ensureStarted()
      const route = request.routingIds.literature
      host.registerWeb(route, this.options.web.handlerFor(route, request.projectId))
      servers.push({
        type: 'http',
        name: WEB_MCP_SERVER_NAME,
        url: host.urlFor('web', route),
        headers: [{ name: 'authorization', value: `Bearer ${token}` }]
      })
    }
    if (
      literatureAllowed &&
      this.options.literature &&
      this.options.mcpHttpHost &&
      this.canPublishHttpRoute(request)
    ) {
      const host = this.options.mcpHttpHost
      const { token } = await host.ensureStarted()
      const routingId = request.routingIds.literature
      host.registerLiterature(
        routingId,
        this.options.literature.handlerFor(routingId, request.projectId)
      )
      servers.push({
        type: 'http',
        name: LITERATURE_MCP_SERVER_NAME,
        url: host.urlFor('literature', routingId),
        headers: [{ name: 'authorization', value: `Bearer ${token}` }]
      })
    }
    if (
      libraryAllowed &&
      this.options.library &&
      this.options.mcpHttpHost &&
      this.canPublishHttpRoute(request)
    ) {
      const host = this.options.mcpHttpHost
      const { token } = await host.ensureStarted()
      const routingId = request.routingIds.literature
      host.registerLiteratureLibrary(
        routingId,
        this.options.library.handlerFor(routingId, request.projectId, request.sessionCwd)
      )
      servers.push({
        type: 'http',
        name: LITERATURE_LIBRARY_MCP_SERVER_NAME,
        url: host.urlFor('library', routingId),
        headers: [{ name: 'authorization', value: `Bearer ${token}` }]
      })
    }
    const scheduleMcp = this.options.schedules
    if (
      scheduleMcp &&
      policyAllowsSessionCapability(request.policy, 'schedule') &&
      this.options.mcpHttpHost &&
      this.canPublishHttpRoute(request)
    ) {
      const host = this.options.mcpHttpHost
      const { token } = await host.ensureStarted()
      const route = request.routingIds.literature
      const url = host.registerSchedule(route, (ownsRoute) =>
        scheduleMcp.server(
          request.projectId,
          (id) => ownsRoute() && this.literatureRoutingIds.get(id) === route,
          notebookAllowed && Boolean(this.options.notebook)
        )
      )
      servers.push({
        type: 'http',
        name: 'open-science-schedule',
        url,
        headers: [{ name: 'authorization', value: 'Bearer ' + token }]
      })
    }
    if (
      pptxAllowed &&
      this.options.pptx &&
      this.options.mcpHttpHost &&
      this.canPublishHttpRoute(request)
    ) {
      const host = this.options.mcpHttpHost
      const { token } = await host.ensureStarted()
      const routingId = request.routingIds.literature
      host.registerPptx(routingId, this.options.pptx.handlerFor(routingId, request.projectId))
      servers.push({
        type: 'http',
        name: PPTX_MCP_SERVER_NAME,
        url: host.urlFor('pptx', routingId),
        headers: [{ name: 'authorization', value: `Bearer ${token}` }]
      })
    }
    const modelFacingServers = servers.map((server) => {
      const name = (server as { name?: unknown }).name
      if (typeof name !== 'string') return server

      const modelFacingName = modelFacingAppMcpServerName(request.framework.id, name)
      return modelFacingName === name ? server : { ...server, name: modelFacingName }
    })
    const modelFacingMcpServerNames = modelFacingServers
      .map((server) => (server as { name?: unknown }).name)
      .filter((name): name is string => typeof name === 'string')
    const canonicalMcpServerNames = modelFacingMcpServerNames.map(canonicalAppMcpServerName)
    const capabilities: SessionCapabilityName[] = []
    if (canonicalMcpServerNames.includes(WEB_MCP_SERVER_NAME)) capabilities.push('web')
    if (canonicalMcpServerNames.includes('open-science-schedule')) capabilities.push('schedule')
    if (canonicalMcpServerNames.includes(ARTIFACT_MCP_SERVER_NAME)) capabilities.push('artifacts')
    if (canonicalMcpServerNames.includes(IMAGE_MCP_SERVER_NAME)) capabilities.push('images')
    if (canonicalMcpServerNames.includes(NOTEBOOK_MCP_SERVER_NAME)) capabilities.push('notebook')
    if (canonicalMcpServerNames.includes(SKILL_IMPORT_MCP_SERVER_NAME)) {
      capabilities.push('skill-import')
    }
    if (canonicalMcpServerNames.includes(PLAN_MCP_SERVER_NAME)) capabilities.push('plan')
    if (canonicalMcpServerNames.includes(LITERATURE_MCP_SERVER_NAME)) {
      capabilities.push('literature')
    }
    if (canonicalMcpServerNames.includes(LITERATURE_LIBRARY_MCP_SERVER_NAME)) {
      capabilities.push('literature-library')
    }
    if (canonicalMcpServerNames.includes(PPTX_MCP_SERVER_NAME)) capabilities.push('pptx')
    if (canonicalMcpServerNames.includes(HOST_MESSAGE_MCP_SERVER_NAME)) {
      capabilities.push('host-message')
    }
    if (
      capabilities.includes('notebook') &&
      policyAllowsSessionCapability(request.policy, 'host-agents')
    ) {
      capabilities.push('host-agents')
    }
    if (
      capabilities.includes('notebook') &&
      policyAllowsSessionCapability(request.policy, 'host-skills')
    ) {
      capabilities.push('host-skills')
    }
    if (
      capabilities.includes('notebook') &&
      policyAllowsSessionCapability(request.policy, 'host-frames')
    ) {
      capabilities.push('host-frames')
    }
    if (
      capabilities.includes('notebook') &&
      policyAllowsSessionCapability(request.policy, 'host-sessions')
    ) {
      capabilities.push('host-sessions')
    }
    if (
      capabilities.includes('notebook') &&
      policyAllowsSessionCapability(request.policy, 'host-llm')
    ) {
      capabilities.push('host-llm')
    }

    const descriptor = freezeDescriptor({
      role: request.policy.role,
      delegation: request.policy.delegation,
      transport: modelFacingServers.length > 0 ? transport : 'none',
      capabilities,
      canonicalMcpServerNames,
      modelFacingMcpServerNames,
      controlRpcMethods:
        capabilities.includes('host-agents') ||
        capabilities.includes('host-skills') ||
        capabilities.includes('host-frames') ||
        capabilities.includes('host-sessions') ||
        capabilities.includes('host-llm')
          ? [...NOTEBOOK_CONTROL_RPC_METHODS]
          : []
    })

    log.info('session capabilities built', {
      framework: request.framework.id,
      role: request.policy.role,
      transport: descriptor.transport,
      count: modelFacingServers.length,
      literatureMounted: descriptor.capabilities.includes('literature'),
      libraryMounted: descriptor.capabilities.includes('literature-library'),
      literatureProvisionedWithSessionNew: request.literatureEnabled
    })

    const bridgeMcpTools = request.bridgeMcpAliasesEnabled
      ? createCodexBridgeMcpTools({
          schedules: capabilities.includes('schedule'),
          artifacts: artifactsAllowed,
          images: capabilities.includes('images'),
          imagePresetId,
          notebook: notebookAllowed
            ? {
                memoryTools: memoryToolsEnabled,
                shellRuntime,
                wslSetupTools: request.wslSetupEnabled
              }
            : undefined,
          library: libraryAllowed
            ? {
                formatReferences: Boolean(libraryHandler?.formatReferences),
                formatCitationDocument: Boolean(libraryHandler?.formatCitationDocument),
                prepareLatexBundle: Boolean(libraryHandler?.prepareLatexBundle),
                acquirePdf: Boolean(libraryHandler?.acquirePdf)
              }
            : false,
          skillImport: capabilities.includes('skill-import'),
          pptx: capabilities.includes('pptx'),
          literature: literatureAllowed
            ? {
                elements: Boolean(literatureHandler?.elements),
                annotations: Boolean(literatureHandler?.annotations)
              }
            : false
        })
      : []
    const bridgeMcpNamespaces = request.bridgeMcpAliasesEnabled
      ? [
          namespaceFor(ARTIFACT_MCP_SERVER_NAME),
          namespaceFor(IMAGE_MCP_SERVER_NAME),
          namespaceFor(NOTEBOOK_MCP_SERVER_NAME),
          // Always claim the Skill Import namespace so a capability refresh removes any stale
          // bridge-wide declaration; tools are still advertised only when the capability mounts.
          namespaceFor(SKILL_IMPORT_MCP_SERVER_NAME),
          namespaceFor(LITERATURE_LIBRARY_MCP_SERVER_NAME),
          namespaceFor(LITERATURE_MCP_SERVER_NAME),
          namespaceFor(PPTX_MCP_SERVER_NAME)
        ]
      : []

    return Object.freeze({
      mcpServers: modelFacingServers,
      descriptor,
      bridgeMcpTools,
      bridgeMcpNamespaces,
      ...(shellRuntime
        ? {
            shellRuntime,
            shellRuntimeAgentContract: shellRuntimeAgentContract(shellRuntime)
          }
        : {})
    })
  }

  private commit(request: CommitSessionCapabilitiesRequest): void {
    const { appSessionId, routingIds, descriptor } = request
    this.sessionCapabilityTokens.set(appSessionId, [...request.capabilityTokens])
    if (routingIds.artifact) this.artifactRoutingIds.set(appSessionId, routingIds.artifact)
    if (routingIds.notebook) {
      this.notebookRoutingIds.set(appSessionId, routingIds.notebook)
      this.registerAlias(
        'notebook',
        routingIds.notebook,
        appSessionId,
        this.options.notebook?.registerSessionAlias
      )
      if (request.notebookIntent) this.notebookIntents.set(appSessionId, request.notebookIntent)
      if (request.notebookToken) this.notebookTokens.set(appSessionId, request.notebookToken)
      this.initialNotebookConnections.delete(appSessionId)
      if (request.initialNotebookConnection?.prepareInitialExecution)
        this.initialNotebookConnections.set(appSessionId, request.initialNotebookConnection)
    }
    if (routingIds.skillImport && this.skillImportEnabled) {
      this.skillImportRoutingIds.set(appSessionId, routingIds.skillImport)
      this.registerAlias(
        'skill import',
        routingIds.skillImport,
        appSessionId,
        this.options.skillImport?.registerSessionAlias
      )
    }
    if (routingIds.plan) {
      this.planRoutingIds.set(appSessionId, routingIds.plan)
      this.registerAlias(
        'plan',
        routingIds.plan,
        appSessionId,
        this.options.plan?.registerSessionAlias
      )
    }
    if (routingIds.sideChat) this.sideChatRoutingIds.set(appSessionId, routingIds.sideChat)
    if (routingIds.literature) {
      this.literatureRoutingIds.set(appSessionId, routingIds.literature)
    }
    const webRevision = descriptor.capabilities.includes('web')
      ? this.options.mcpHttpHost?.webRouteRevision(routingIds.literature)
      : undefined
    if (descriptor.capabilities.includes('web') && webRevision)
      this.webRouteRevisions.set(appSessionId, webRevision)
    else this.webRouteRevisions.delete(appSessionId)
    this.descriptors.set(appSessionId, descriptor)
    if (request.shellRuntime) this.shellRuntimeBindings.set(appSessionId, request.shellRuntime)
    this.committedSessionIds.add(appSessionId)
    this.commitNotebookRelease(appSessionId, request.notebookRelease)
    this.commitPlanRelease(appSessionId, request.planRelease)
  }

  private restoreCommittedHttpRoutes(
    appSessionId: string,
    projectId: string,
    workspaceCwd: string
  ): void {
    const descriptor = this.descriptors.get(appSessionId)
    const committed = this.mcpServers.get(appSessionId)
    const routingId = this.literatureRoutingIds.get(appSessionId)
    try {
      for (const restore of committed?.restoreSessionToolRoutes ?? []) restore()
      committed?.restoreNotebookRoute?.()
      if (this.skillImportEnabled) committed?.restoreSkillImportRoute?.()
      if (!routingId || !descriptor || !this.options.mcpHttpHost) return
      committed?.restoreScheduleRoute?.()
      committed?.restoreWebRoute?.()
      if (descriptor.capabilities.includes('web')) {
        const revision = this.options.mcpHttpHost.webRouteRevision(routingId)
        if (revision) this.webRouteRevisions.set(appSessionId, revision)
      }
      if (descriptor.capabilities.includes('literature') && this.options.literature) {
        this.options.mcpHttpHost.registerLiterature(
          routingId,
          this.options.literature.handlerFor(appSessionId, projectId)
        )
      }
      if (descriptor.capabilities.includes('literature-library') && this.options.library) {
        this.options.mcpHttpHost.registerLiteratureLibrary(
          routingId,
          this.options.library.handlerFor(appSessionId, projectId, workspaceCwd)
        )
      }
      if (descriptor.capabilities.includes('pptx') && this.options.pptx) {
        this.options.mcpHttpHost.registerPptx(
          routingId,
          this.options.pptx.handlerFor(appSessionId, projectId)
        )
      }
    } catch (error) {
      safeLogError('committed HTTP MCP route restoration failed', {
        ...diagnosticErrorFields(error),
        sessionId: appSessionId,
        routingId
      })
    }
  }

  private captureCommittedSessionToolRoutes(
    stableId: string | undefined,
    descriptor: EffectiveSessionCapabilityDescriptor
  ): CommittedSessionToolRoutes | undefined {
    const host = this.options.mcpHttpHost
    if (!stableId || descriptor.transport !== 'http' || !host) return
    // Only stable routing IDs can collide with a subsequent provision. Capture the
    // published capability set, never entries left over from a different policy.
    const kinds = [
      ['artifacts', 'artifact'],
      ['images', 'image'],
      ['host-message', 'host-message'],
      ['plan', 'plan']
    ] as const
    const restoreSessionToolRoutes: (() => void)[] = []
    for (const [capability, kind] of kinds) {
      if (!descriptor.capabilities.includes(capability)) continue
      const restore = host.captureSessionToolRoute?.(kind, stableId)
      if (restore) restoreSessionToolRoutes.push(restore)
    }
    return {
      restoreSessionToolRoutes,
      restoreSkillImportRoute: descriptor.capabilities.includes('skill-import')
        ? host.captureSessionToolRoute?.('skill-import', stableId)
        : undefined,
      restoreNotebookRoute: descriptor.capabilities.includes('notebook')
        ? host.captureSessionToolRoute?.('notebook', stableId)
        : undefined
    }
  }

  private revokeProvisional(request: RevokeProvisionalSessionCapabilitiesRequest): void {
    // Check ownership before concrete releases remove the current credential projections.
    if (
      request.notebookSessionId &&
      request.ownsStableIdentity &&
      !this.committedSessionIds.has(request.notebookSessionId)
    ) {
      this.releaseSessionCapabilities(request.notebookSessionId, request.capabilityTokens)
    }
    if (request.usedHttpTransport && this.options.mcpHttpHost) {
      for (const routingId of new Set(request.routingIds)) {
        if (!routingId) continue
        try {
          this.options.mcpHttpHost.unregister(routingId)
        } catch (error) {
          safeLogError('provisional http MCP route cleanup failed', {
            ...diagnosticErrorFields(error),
            routingId
          })
        }
      }
    }

    if (request.notebookRelease) {
      try {
        request.notebookRelease()
      } catch (error) {
        safeLogError('provisional notebook capability cleanup failed', {
          ...diagnosticErrorFields(error),
          sessionId: request.notebookSessionId
        })
      }
    }
    if (request.skillImportRelease) {
      try {
        request.skillImportRelease()
      } catch (error) {
        safeLogError('provisional Skill import capability cleanup failed', {
          ...diagnosticErrorFields(error)
        })
      }
    }
    if (request.planRelease) {
      try {
        request.planRelease()
      } catch (error) {
        safeLogError('provisional Plan capability cleanup failed', {
          ...diagnosticErrorFields(error)
        })
      }
    }
  }

  revokeSession(appSessionId: string): void {
    this.options.web?.cancelSession?.(appSessionId)
    if (!this.committedSessionIds.has(appSessionId)) return

    this.options.unregisterBridgeMcpSession?.(appSessionId)
    const bridgeMcpSessionKey = this.bridgeMcpSessionKeys.get(appSessionId)
    if (bridgeMcpSessionKey && bridgeMcpSessionKey !== appSessionId) {
      this.options.unregisterBridgeMcpSession?.(bridgeMcpSessionKey)
    }
    this.bridgeMcpSessionKeys.delete(appSessionId)

    if (this.options.mcpHttpHost) {
      const routingIds = [
        this.artifactRoutingIds.get(appSessionId),
        this.notebookRoutingIds.get(appSessionId),
        this.skillImportRoutingIds.get(appSessionId),
        this.planRoutingIds.get(appSessionId),
        this.sideChatRoutingIds.get(appSessionId),
        this.literatureRoutingIds.get(appSessionId)
      ]
      for (const routingId of routingIds) {
        if (!routingId) continue
        try {
          this.options.mcpHttpHost.unregister(routingId)
        } catch (error) {
          safeLogError('committed http MCP route cleanup failed', {
            ...diagnosticErrorFields(error),
            routingId,
            sessionId: appSessionId
          })
        }
      }
    }

    this.artifactRoutingIds.delete(appSessionId)
    this.notebookRoutingIds.delete(appSessionId)
    this.notebookIntents.delete(appSessionId)
    this.delegateContexts.delete(appSessionId)
    this.notebookTokens.delete(appSessionId)
    this.initialNotebookConnections.delete(appSessionId)
    this.skillImportRoutingIds.delete(appSessionId)
    this.planRoutingIds.delete(appSessionId)
    this.sideChatRoutingIds.delete(appSessionId)
    this.mcpServers.delete(appSessionId)
    this.literatureRoutingIds.delete(appSessionId)
    this.literatureEnabledSessionIds.delete(appSessionId)
    this.webRouteRevisions.delete(appSessionId)
    this.descriptors.delete(appSessionId)
    this.shellRuntimeBindings.delete(appSessionId)
    this.committedSessionIds.delete(appSessionId)
    this.releaseSessionCapabilities(appSessionId)
    this.sessionCapabilityTokens.delete(appSessionId)
    this.releaseCommittedNotebookCapability(appSessionId)
    this.releaseCommittedSkillImportCapability(appSessionId)
    this.releaseCommittedPlanCapability(appSessionId)
    this.skillRuntimeReleases.get(appSessionId)?.()
    this.skillRuntimeReleases.delete(appSessionId)
  }

  forgetSetupSession(appSessionId: string): Promise<void> | undefined {
    return this.options.wslSetupSessions?.forget?.(appSessionId)
  }

  isWslSetupSession(appSessionId: string): Promise<boolean> {
    return this.options.wslSetupSessions?.isBound(appSessionId) ?? Promise.resolve(false)
  }

  dispose(sessionIds: Iterable<string> = []): void {
    this.provisionalGeneration += 1
    const ownedSessionIds = new Set([
      ...sessionIds,
      ...this.artifactRoutingIds.keys(),
      ...this.notebookRoutingIds.keys(),
      ...this.skillImportRoutingIds.keys(),
      ...this.planRoutingIds.keys(),
      ...this.sideChatRoutingIds.keys(),
      ...this.literatureRoutingIds.keys(),
      ...this.notebookCapabilityReleases.keys(),
      ...this.skillImportCapabilityReleases.keys(),
      ...this.planCapabilityReleases.keys(),
      ...this.skillRuntimeReleases.keys(),
      ...this.mcpServers.keys(),
      ...this.descriptors.keys(),
      ...this.committedSessionIds
    ])
    for (const sessionId of ownedSessionIds) {
      this.options.unregisterBridgeMcpSession?.(sessionId)
      const bridgeMcpSessionKey = this.bridgeMcpSessionKeys.get(sessionId)
      if (bridgeMcpSessionKey && bridgeMcpSessionKey !== sessionId) {
        this.options.unregisterBridgeMcpSession?.(bridgeMcpSessionKey)
      }
      this.bridgeMcpSessionKeys.delete(sessionId)
      this.releaseSessionCapabilities(sessionId)
      this.releaseCommittedNotebookCapability(sessionId)
      this.releaseCommittedSkillImportCapability(sessionId)
      this.releaseCommittedPlanCapability(sessionId)
      this.skillRuntimeReleases.get(sessionId)?.()
    }
    this.sessionCapabilityTokens.clear()
    this.artifactRoutingIds.clear()
    this.notebookRoutingIds.clear()
    this.notebookIntents.clear()
    this.delegateContexts.clear()
    this.notebookTokens.clear()
    this.initialNotebookConnections.clear()
    this.skillImportRoutingIds.clear()
    this.planRoutingIds.clear()
    this.sideChatRoutingIds.clear()
    this.webRouteRevisions.clear()
    this.literatureRoutingIds.clear()
    this.notebookCapabilityReleases.clear()
    this.skillImportCapabilityReleases.clear()
    this.planCapabilityReleases.clear()
    this.skillRuntimeReleases.clear()
    this.mcpServers.clear()
    this.literatureEnabledSessionIds.clear()
    this.descriptors.clear()
    this.shellRuntimeBindings.clear()
    this.committedSessionIds.clear()
    this.bridgeMcpSessionKeys.clear()
    // In-flight provisions retain terminal cleanup ownership across teardown. A same-id successor
    // supersedes that ownership when it starts provisioning.
  }

  clearHttpRoutes(): void {
    this.options.mcpHttpHost?.clear()
  }

  artifactRoutingIdFor(appSessionId: string): string | undefined {
    return this.artifactRoutingIds.get(appSessionId)
  }

  sideChatSessionForRoute(routingId: string): string | undefined {
    for (const [sessionId, route] of this.sideChatRoutingIds) {
      if (route === routingId) return sessionId
    }
    return undefined
  }

  mcpServerNamesFor(appSessionId: string): readonly string[] {
    return this.descriptors.get(appSessionId)?.canonicalMcpServerNames ?? []
  }

  // Main-only identity of the committed capability provision. The frozen descriptor is replaced
  // when a provision commits and removed when the session is revoked; callers must compare object
  // identity, not fields or a value supplied by an ACP peer.
  capabilityRevisionFor(appSessionId: string): object | undefined {
    return this.descriptors.get(appSessionId)
  }

  // Pi's experimental permission path only admits methods from Main-provisioned capabilities.
  // Framework-contributed server names do not establish app ownership. Expand this inventory only
  // alongside the Main owner of the corresponding capability and its real permission checks.
  piPermissionCapabilitiesFor(appSessionId: string):
    | Readonly<{
        role: 'primary' | 'side-chat'
        revision: object
        mcpServerNames: readonly string[]
        allowedToolIdentities: ReadonlySet<string>
      }>
    | undefined {
    const descriptor = this.descriptors.get(appSessionId)
    if (!descriptor || (descriptor.role !== 'primary' && descriptor.role !== 'side-chat'))
      return undefined
    const allowed = new Set<string>()
    // The side-chat policy admits only host-message, so a Side chat binds only its relay tool.
    if (descriptor.capabilities.includes('host-message'))
      allowed.add(`${HOST_MESSAGE_MCP_SERVER_NAME}/${HOST_SEND_MESSAGE_TOOL_NAME}`)
    const ownedServers = new Set<string>()
    if (descriptor.capabilities.includes('notebook')) {
      for (const tool of NOTEBOOK_RPC_TOOLS) allowed.add(`${NOTEBOOK_MCP_SERVER_NAME}/${tool.name}`)
    }
    if (descriptor.capabilities.includes('artifacts')) ownedServers.add(ARTIFACT_MCP_SERVER_NAME)
    if (descriptor.capabilities.includes('images')) ownedServers.add(IMAGE_MCP_SERVER_NAME)
    if (descriptor.capabilities.includes('skill-import'))
      ownedServers.add(SKILL_IMPORT_MCP_SERVER_NAME)
    if (descriptor.capabilities.includes('plan')) ownedServers.add(PLAN_MCP_SERVER_NAME)
    if (descriptor.capabilities.includes('schedule')) ownedServers.add(SCHEDULE_MCP_NAME)
    if (descriptor.capabilities.includes('literature')) ownedServers.add(LITERATURE_MCP_SERVER_NAME)
    if (descriptor.capabilities.includes('literature-library'))
      ownedServers.add(LITERATURE_LIBRARY_MCP_SERVER_NAME)
    if (descriptor.capabilities.includes('pptx')) ownedServers.add(PPTX_MCP_SERVER_NAME)
    for (const identity of appMcpToolIdentities()) {
      const slash = identity.indexOf('/')
      if (slash > 0 && ownedServers.has(identity.slice(0, slash))) allowed.add(identity)
    }
    const skillServer = this.piOwnedSkillServers.get(descriptor)
    if (skillServer && isOwnedSkillRuntimeAcpServer(skillServer)) {
      allowed.add(`${SKILL_RUNTIME_MCP_SERVER_NAME}/${LOAD_SKILL_TOOL_NAME}`)
    }
    return {
      role: descriptor.role,
      revision: descriptor,
      mcpServerNames: descriptor.canonicalMcpServerNames,
      allowedToolIdentities: allowed
    }
  }

  webToolOperationFor(appSessionId: string, identity: string): 'search' | 'fetch' | undefined {
    const descriptor = this.descriptors.get(appSessionId)
    const route = this.literatureRoutingIds.get(appSessionId)
    if (
      !descriptor?.capabilities.includes('web') ||
      !route ||
      !this.webRouteRevisions.has(appSessionId) ||
      this.webRouteRevisions.get(appSessionId) !== this.options.mcpHttpHost?.webRouteRevision(route)
    )
      return undefined
    if (identity === `${WEB_MCP_SERVER_NAME}/web_fetch`) return 'fetch'
    if (identity === `${WEB_MCP_SERVER_NAME}/web_search`) return 'search'
    return undefined
  }

  shellRuntimeBindingFor(appSessionId: string): ShellRuntimeBinding | undefined {
    return this.shellRuntimeBindings.get(appSessionId)
  }

  bindOpenCodeNotebookTurn(
    appSessionId: string,
    providerSessionId: string,
    promptMessageId: string
  ): (() => void) | undefined {
    const routingId = this.notebookRoutingIds.get(appSessionId)
    return routingId
      ? this.options.mcpHttpHost?.bindOpenCodeNotebookTurn(
          routingId,
          providerSessionId,
          appSessionId,
          promptMessageId
        )
      : undefined
  }

  mcpServersFor(appSessionId: string): readonly McpServer[] {
    return this.mcpServers.get(appSessionId)?.servers ?? []
  }

  notebookExecutionIntentFor(appSessionId: string): NotebookExecutionIntent | undefined {
    return this.notebookIntents.get(appSessionId)
  }

  notebookCredentialFor(appSessionId: string): string | undefined {
    return this.notebookTokens.get(appSessionId)
  }

  commitNotebookDispatch(appSessionId: string): void {
    // Cancellation before the actual adapter dispatch leaves the first-send activation available.
    this.initialNotebookConnections.delete(appSessionId)
  }

  async prepareNotebookConnectionRefresh(request: {
    appSessionId: string
    projectId: string
    cwd: string
    executionIntent: NotebookExecutionIntent
    preserveSessionIntent?: boolean
  }): Promise<{
    mcpServers: readonly McpServer[]
    providerRefreshRequired: boolean
    commit(intent?: NotebookExecutionIntent): void
    release(): void
  }> {
    const { appSessionId, projectId, cwd, executionIntent, preserveSessionIntent } = request
    const previous = this.mcpServers.get(appSessionId)
    const old = previous?.servers.find(
      (server) => canonicalAppMcpServerName(server.name) === NOTEBOOK_MCP_SERVER_NAME
    )
    const routingId = this.notebookRoutingIds.get(appSessionId)
    const notebook = this.options.notebook
    if (!previous || !old || !routingId || !notebook)
      throw new Error('Notebook capability is unavailable.')
    const initial = this.initialNotebookConnections.get(appSessionId)
    if (initial?.prepareInitialExecution) {
      const preparation = initial.prepareInitialExecution(executionIntent, preserveSessionIntent)
      return {
        mcpServers: previous.servers,
        providerRefreshRequired: false,
        commit: (intent = executionIntent) => {
          if (
            this.initialNotebookConnections.get(appSessionId) !== initial ||
            this.mcpServers.get(appSessionId) !== previous
          )
            throw new Error('Notebook execution preparation was superseded.')
          preparation.commit(intent)
          this.notebookIntents.set(appSessionId, intent)
        },
        release: preparation.release
      }
    }
    let connection: NotebookRpcConnection | undefined
    let commitExecution: ((intent?: NotebookExecutionIntent) => void) | undefined
    let rollbackHttpRoute: (() => void) | undefined
    try {
      const environment = await this.buildNotebookEnvironment(
        routingId,
        cwd,
        projectId,
        notebook.memoryTools ?? true,
        this.shellRuntimeBindings.get(appSessionId) ?? defaultShellRuntimeBinding(),
        (value) => {
          connection = value
          commitExecution = value.deferExecution?.()
        },
        (await this.options.wslSetupSessions?.isBound(appSessionId)) === true,
        executionIntent,
        this.delegateContexts.get(appSessionId),
        preserveSessionIntent
      )
      if (!environment || !connection) throw new Error('Notebook capability is unavailable.')
      const ownedConnection = connection
      let replacement: McpServer
      if ('command' in old) {
        replacement = {
          ...createNotebookMcpServerConfig({
            command: notebook.mcpCommand ?? process.execPath,
            entryPath: notebook.mcpEntryPath,
            memoryTools: notebook.memoryTools ?? true,
            ...environment
          }),
          name: old.name
        }
      } else {
        const host = this.options.mcpHttpHost
        if (!host) throw new Error('Notebook HTTP host is unavailable.')
        const { token } = await host.ensureStarted()
        rollbackHttpRoute = host.registerNotebook(routingId, {
          ...environment,
          memoryTools: notebook.memoryTools ?? true
        })
        replacement = {
          type: 'http',
          name: old.name,
          url: host.urlFor('notebook', routingId),
          headers: [{ name: 'authorization', value: `Bearer ${token}` }]
        }
      }
      const mcpServers = Object.freeze(
        previous.servers.map((server) => (server === old ? replacement : server))
      )
      let finalized = false
      return {
        mcpServers,
        providerRefreshRequired: !this.options.mcpHttpHost?.desktopTools,
        commit: (intent = executionIntent) => {
          if (finalized) throw new Error('Notebook capability refresh is already finalized.')
          if (this.mcpServers.get(appSessionId) !== previous)
            throw new Error('Notebook capability refresh was superseded.')
          commitExecution?.(intent)
          const oldToken = this.notebookTokens.get(appSessionId)
          const tokens = this.sessionCapabilityTokens.get(appSessionId) ?? []
          this.sessionCapabilityTokens.set(appSessionId, [
            ...tokens.filter((token) => token !== oldToken),
            ownedConnection.token
          ])
          this.notebookTokens.set(appSessionId, ownedConnection.token)
          this.notebookIntents.set(appSessionId, intent)
          this.mcpServers.set(appSessionId, {
            ...previous,
            servers: mcpServers,
            restoreNotebookRoute:
              routingId === appSessionId && 'url' in replacement
                ? this.options.mcpHttpHost?.captureSessionToolRoute?.('notebook', routingId)
                : undefined
          })
          this.commitNotebookRelease(appSessionId, ownedConnection.release)
          finalized = true
        },
        release: () => {
          if (finalized) return
          finalized = true
          rollbackHttpRoute?.()
          ownedConnection.release?.()
        }
      }
    } catch (error) {
      rollbackHttpRoute?.()
      try {
        connection?.release?.()
      } catch (cleanupError) {
        safeLogError('failed notebook capability refresh cleanup failed', {
          ...diagnosticErrorFields(cleanupError),
          sessionId: appSessionId
        })
      }
      throw error
    }
  }

  enableLiterature(appSessionId: string): boolean {
    if (!this.options.literature || this.literatureEnabledSessionIds.has(appSessionId)) return false
    this.literatureEnabledSessionIds.add(appSessionId)
    return true
  }

  rollbackLiteratureEnable(appSessionId: string): void {
    if (this.descriptors.get(appSessionId)?.capabilities.includes('literature')) return
    this.literatureEnabledSessionIds.delete(appSessionId)
  }

  disableLiterature(appSessionId: string): boolean {
    const wasEnabled = this.literatureEnabledSessionIds.delete(appSessionId)
    return (
      wasEnabled || this.descriptors.get(appSessionId)?.capabilities.includes('literature') === true
    )
  }

  isSkillImportEnabled(): boolean {
    return this.skillImportEnabled
  }

  // Skill-import enablement is preference-backed and may change between connections. Refresh it
  // before projecting tooling guidance into backend-native instructions, which happens before the
  // concrete session capability set is built.
  async refreshDynamicAvailability(): Promise<void> {
    this.imagePresetId = await this.options.artifacts?.imageMcp?.getPresetId()
    if (!this.options.skillImport) return
    this.skillImportEnabled = (await this.options.skillImport.isEnabled?.()) ?? true
  }

  toolingAvailability(input: {
    framework: Pick<AgentFramework, 'acceptsStdioMcp'>
    nativeMcpEnabled: boolean
    bridgeMcpAliasesEnabled: boolean
    policy: SessionCapabilityPolicy
  }): Readonly<{
    artifacts: boolean
    images: boolean
    notebook: boolean
    skillImport: boolean
    plan: boolean
    hostAgents: boolean
    hostSkills: boolean
  }> {
    const transportAvailable = input.framework.acceptsStdioMcp || Boolean(this.options.mcpHttpHost)
    const notebook =
      transportAvailable &&
      Boolean(this.options.notebook) &&
      policyAllowsSessionCapability(input.policy, 'notebook')
    return Object.freeze({
      images:
        transportAvailable &&
        Boolean(this.imagePresetId) &&
        (input.nativeMcpEnabled || input.bridgeMcpAliasesEnabled) &&
        policyAllowsSessionCapability(input.policy, 'artifacts'),
      artifacts:
        transportAvailable &&
        Boolean(this.options.artifacts) &&
        (input.nativeMcpEnabled || input.bridgeMcpAliasesEnabled) &&
        policyAllowsSessionCapability(input.policy, 'artifacts'),
      notebook,
      skillImport:
        transportAvailable &&
        this.skillImportEnabled &&
        Boolean(this.options.skillImport) &&
        policyAllowsSessionCapability(input.policy, 'skill-import'),
      plan:
        transportAvailable &&
        Boolean(this.options.plan) &&
        policyAllowsSessionCapability(input.policy, 'plan'),
      hostAgents: notebook && policyAllowsSessionCapability(input.policy, 'host-agents'),
      hostSkills: notebook && policyAllowsSessionCapability(input.policy, 'host-skills')
    })
  }

  private async buildArtifactEnvironment(
    routingId: string,
    sessionCwd: string,
    projectId: string,
    delegate?: DelegateSessionContext
  ): Promise<ArtifactMcpEnvironment | undefined> {
    if (!this.options.artifacts || !routingId) return undefined
    const connection = await this.options.artifacts.getRpcConnection?.()
    return {
      storageRoot: this.options.artifacts.dataRoot,
      projectId: projectId,
      sessionId: routingId,
      currentRunFile:
        delegate?.artifactCurrentRunFile ??
        this.options.artifacts.currentRunFile ??
        getArtifactCurrentRunFilePath(this.options.artifacts.dataRoot, projectId, routingId),
      allowedImportRoots: [sessionCwd],
      rpcEndpoint: connection?.endpoint,
      rpcSocketPath: connection?.socketPath
    }
  }

  private async buildNotebookEnvironment(
    routingId: string,
    sessionCwd: string,
    projectId: string,
    memoryTools: boolean,
    shellRuntime: ShellRuntimeBinding,
    onConnection?: (connection: NotebookRpcConnection) => void,
    wslSetupEnabled = false,
    executionIntent?: NotebookExecutionIntent,
    delegate?: DelegateSessionContext,
    preserveSessionIntent?: boolean
  ): Promise<NotebookMcpEnvironment | undefined> {
    if (!this.options.notebook || !routingId) return undefined
    if (!this.options.notebook.getRpcConnection) {
      throw new Error('Notebook runtime RPC connection is not configured.')
    }
    // A delegated Attempt owns its notebook route; several Attempts may share one framework
    // process, so the connection cannot come from the runtime-wide option.
    const connection = delegate
      ? executionIntent && delegate.notebook.refreshExecutionIntent
        ? await delegate.notebook.refreshExecutionIntent(executionIntent)
        : delegate.notebook
      : await this.options.notebook.getRpcConnection({
          sessionId: routingId,
          projectId: projectId,
          memoryTools,
          ...(executionIntent ? { executionIntent } : {}),
          ...(preserveSessionIntent ? { preserveSessionIntent } : {})
        })
    onConnection?.(connection)
    return {
      endpoint: connection.endpoint,
      socketPath: connection.socketPath,
      bindManagedTurn: connection.bindManagedTurn,
      token: connection.token,
      projectId: projectId,
      sessionId: routingId,
      workspaceCwd: sessionCwd,
      shellRuntime,
      wslSetupTools: wslSetupEnabled
    }
  }

  private async buildSkillImportEnvironment(
    routingId: string,
    onConnection?: (connection: SessionSkillImportConnection) => void
  ): Promise<SkillImportMcpEnvironment | undefined> {
    if (!this.options.skillImport || !routingId) return undefined
    await this.refreshDynamicAvailability()
    if (!this.skillImportEnabled) return undefined
    const connection = await this.options.skillImport.getRpcConnection({ sessionId: routingId })
    onConnection?.(connection)
    return { ...connection, sessionId: routingId }
  }

  private async buildPlanEnvironment(
    routingId: string,
    projectId: string,
    onConnection?: (connection: NotebookRpcConnection) => void
  ): Promise<PlanMcpEnvironment | undefined> {
    if (!this.options.plan || !routingId) return undefined
    const connection = await this.options.plan.getRpcConnection({
      sessionId: routingId,
      projectId,
      replaceExisting: false
    })
    onConnection?.(connection)
    return { ...connection, projectId, sessionId: routingId }
  }

  private async buildStdioServers(
    request: BuildSessionCapabilitiesRequest,
    enabled: {
      artifacts: boolean
      images: boolean
      imagePresetId?: string
      notebook: boolean
      skillImport: boolean
      plan: boolean
      hostMessage: boolean
      memoryTools: boolean
      shellRuntime?: ShellRuntimeBinding
    }
  ): Promise<McpServer[]> {
    const servers: McpServer[] = []
    if (enabled.artifacts) {
      const environment = await this.buildArtifactEnvironment(
        request.routingIds.artifact,
        request.sessionCwd,
        request.projectId,
        request.delegate
      )
      if (environment && this.options.artifacts) {
        servers.push(
          createArtifactMcpServerConfig({
            command: this.options.artifacts.mcpCommand ?? process.execPath,
            entryPath: this.options.artifacts.mcpEntryPath,
            ...environment,
            sessionAttachments: request.policy.role === 'primary' && !request.delegate
          })
        )
      }
    }
    if (enabled.images) {
      const environment = await this.buildArtifactEnvironment(
        request.routingIds.artifact,
        request.sessionCwd,
        request.projectId,
        request.delegate
      )
      if (environment && this.options.artifacts) {
        servers.push(
          createImageMcpServerConfig({
            presetId: enabled.imagePresetId,
            command: this.options.artifacts.mcpCommand ?? process.execPath,
            entryPath: this.options.artifacts.mcpEntryPath,
            ...environment
          })
        )
      }
    }
    if (enabled.notebook) {
      const environment = await this.buildNotebookEnvironment(
        request.routingIds.notebook,
        request.sessionCwd,
        request.projectId,
        enabled.memoryTools,
        enabled.shellRuntime ?? defaultShellRuntimeBinding(),
        request.onNotebookConnection,
        request.wslSetupEnabled,
        undefined,
        request.delegate
      )
      if (environment && this.options.notebook) {
        servers.push(
          createNotebookMcpServerConfig({
            command: this.options.notebook.mcpCommand ?? process.execPath,
            entryPath: this.options.notebook.mcpEntryPath,
            memoryTools: enabled.memoryTools,
            ...environment
          })
        )
      }
    }
    if (enabled.skillImport) {
      const environment = await this.buildSkillImportEnvironment(
        request.routingIds.skillImport,
        request.onSkillImportConnection
      )
      if (environment && this.options.skillImport) {
        servers.push(
          createSkillImportMcpServerConfig({
            command: this.options.skillImport.mcpCommand ?? process.execPath,
            entryPath: this.options.skillImport.mcpEntryPath,
            ...environment
          })
        )
      }
    }
    if (enabled.plan) {
      const environment = await this.buildPlanEnvironment(
        request.routingIds.plan,
        request.projectId,
        request.onPlanConnection
      )
      if (environment && this.options.plan) {
        servers.push(
          createPlanMcpServerConfig({
            command: this.options.plan.mcpCommand ?? process.execPath,
            entryPath: this.options.plan.mcpEntryPath,
            ...environment
          })
        )
      }
    }
    return servers
  }

  private async buildHttpServers(
    request: BuildSessionCapabilitiesRequest,
    enabled: {
      artifacts: boolean
      images: boolean
      imagePresetId?: string
      notebook: boolean
      skillImport: boolean
      plan: boolean
      hostMessage: boolean
      memoryTools: boolean
      shellRuntime?: ShellRuntimeBinding
    }
  ): Promise<McpServer[]> {
    const host = this.options.mcpHttpHost
    if (!host) return []
    const { token } = await host.ensureStarted()
    const authHeader = { name: 'authorization', value: `Bearer ${token}` }
    const servers: McpServer[] = []

    if (enabled.artifacts) {
      const environment = await this.buildArtifactEnvironment(
        request.routingIds.artifact,
        request.sessionCwd,
        request.projectId,
        request.delegate
      )
      if (environment && this.canPublishHttpRoute(request)) {
        host.registerArtifact(request.routingIds.artifact, {
          ...environment,
          sessionAttachments: request.policy.role === 'primary' && !request.delegate
        })
        servers.push({
          type: 'http',
          name: ARTIFACT_MCP_SERVER_NAME,
          url: host.urlFor('artifact', request.routingIds.artifact),
          headers: [authHeader]
        })
      }
    }
    if (enabled.images) {
      const environment = await this.buildArtifactEnvironment(
        request.routingIds.artifact,
        request.sessionCwd,
        request.projectId,
        request.delegate
      )
      if (environment && this.canPublishHttpRoute(request)) {
        host.registerImage(request.routingIds.artifact, {
          ...environment,
          presetId: enabled.imagePresetId
        })
        servers.push({
          type: 'http',
          name: IMAGE_MCP_SERVER_NAME,
          url: host.urlFor('image', request.routingIds.artifact),
          headers: [authHeader]
        })
      }
    }
    if (enabled.notebook) {
      const environment = await this.buildNotebookEnvironment(
        request.routingIds.notebook,
        request.sessionCwd,
        request.projectId,
        enabled.memoryTools,
        enabled.shellRuntime ?? defaultShellRuntimeBinding(),
        request.onNotebookConnection,
        request.wslSetupEnabled,
        undefined,
        request.delegate
      )
      if (environment && this.options.notebook && this.canPublishHttpRoute(request)) {
        host.registerNotebook(request.routingIds.notebook, {
          ...environment,
          memoryTools: enabled.memoryTools
        })
        servers.push({
          type: 'http',
          name: NOTEBOOK_MCP_SERVER_NAME,
          url: host.urlFor('notebook', request.routingIds.notebook),
          headers: [authHeader]
        })
      }
    }
    if (enabled.skillImport) {
      const environment = await this.buildSkillImportEnvironment(
        request.routingIds.skillImport,
        request.onSkillImportConnection
      )
      if (environment && this.canPublishHttpRoute(request)) {
        host.registerSkillImport(request.routingIds.skillImport, environment)
        servers.push({
          type: 'http',
          name: SKILL_IMPORT_MCP_SERVER_NAME,
          url: host.urlFor('skill-import', request.routingIds.skillImport),
          headers: [authHeader]
        })
      }
    }
    if (enabled.plan) {
      const environment = await this.buildPlanEnvironment(
        request.routingIds.plan,
        request.projectId,
        request.onPlanConnection
      )
      if (environment && this.canPublishHttpRoute(request)) {
        host.registerPlan(request.routingIds.plan, environment)
        servers.push({
          type: 'http',
          name: PLAN_MCP_SERVER_NAME,
          url: host.urlFor('plan', request.routingIds.plan),
          headers: [authHeader]
        })
      }
    }
    if (enabled.hostMessage && this.options.sideChat && this.canPublishHttpRoute(request)) {
      const routingId = request.routingIds.sideChat
      host.registerHostMessage(routingId, {
        sendMessage: (input) => this.options.sideChat!.sendMessage(routingId, input)
      })
      servers.push({
        type: 'http',
        name: HOST_MESSAGE_MCP_SERVER_NAME,
        url: host.urlFor('host-message', routingId),
        headers: [authHeader]
      })
    }
    return servers
  }

  private canPublishHttpRoute(request: BuildSessionCapabilitiesRequest): boolean {
    return (
      request.provisionGeneration === this.provisionalGeneration &&
      this.ownsProvisionalRoutingIds(request.routingIds, request.routingOwner)
    )
  }

  private trackProvisionalRoutingOwner(routingIds: SessionCapabilityRoutingIds): object {
    const owner = {}
    for (const routingId of new Set(Object.values(routingIds))) {
      if (routingId) this.provisionalRoutingOwners.set(routingId, owner)
    }
    return owner
  }

  private ownsProvisionalRoutingIds(
    routingIds: SessionCapabilityRoutingIds,
    owner: object
  ): boolean {
    for (const routingId of new Set(Object.values(routingIds))) {
      if (routingId && this.provisionalRoutingOwners.get(routingId) !== owner) return false
    }
    return true
  }

  private finishProvisionalRoutingOwner(
    routingIds: SessionCapabilityRoutingIds,
    owner: object
  ): void {
    for (const routingId of new Set(Object.values(routingIds))) {
      if (routingId && this.provisionalRoutingOwners.get(routingId) === owner) {
        this.provisionalRoutingOwners.delete(routingId)
      }
    }
  }

  private registerAlias(
    kind: string,
    aliasSessionId: string,
    appSessionId: string,
    register: ((aliasSessionId: string, sessionId: string) => void) | undefined
  ): void {
    if (!register || aliasSessionId === appSessionId) return
    try {
      register(aliasSessionId, appSessionId)
    } catch (error) {
      safeLogError(`register ${kind} session alias failed`, {
        ...diagnosticErrorFields(error),
        aliasSessionId,
        sessionId: appSessionId
      })
    }
  }

  private commitNotebookRelease(sessionId: string, release: (() => void) | undefined): void {
    const previousRelease = this.notebookCapabilityReleases.get(sessionId)
    if (previousRelease === release) return
    if (release) this.notebookCapabilityReleases.set(sessionId, release)
    else this.notebookCapabilityReleases.delete(sessionId)
    if (!previousRelease) return
    try {
      previousRelease()
    } catch (error) {
      safeLogError('replaced notebook capability cleanup failed', {
        ...diagnosticErrorFields(error),
        sessionId
      })
    }
  }

  private releaseCommittedNotebookCapability(sessionId: string): void {
    const release = this.notebookCapabilityReleases.get(sessionId)
    this.notebookCapabilityReleases.delete(sessionId)
    if (!release) return
    try {
      release()
    } catch (error) {
      safeLogError('committed notebook capability cleanup failed', {
        ...diagnosticErrorFields(error),
        sessionId
      })
    }
  }

  private commitSkillImportRelease(sessionId: string, release: (() => void) | undefined): void {
    const previousRelease = this.skillImportCapabilityReleases.get(sessionId)
    if (previousRelease === release) return
    if (release) this.skillImportCapabilityReleases.set(sessionId, release)
    else this.skillImportCapabilityReleases.delete(sessionId)
    if (!previousRelease) return
    try {
      previousRelease()
    } catch (error) {
      safeLogError('replaced Skill import capability cleanup failed', {
        ...diagnosticErrorFields(error),
        sessionId
      })
    }
  }

  private releaseCommittedSkillImportCapability(sessionId: string): void {
    const release = this.skillImportCapabilityReleases.get(sessionId)
    this.skillImportCapabilityReleases.delete(sessionId)
    if (!release) return
    try {
      release()
    } catch (error) {
      safeLogError('committed Skill import capability cleanup failed', {
        ...diagnosticErrorFields(error),
        sessionId
      })
    }
  }

  private commitPlanRelease(sessionId: string, release: (() => void) | undefined): void {
    const previousRelease = this.planCapabilityReleases.get(sessionId)
    if (previousRelease === release) return
    if (release) this.planCapabilityReleases.set(sessionId, release)
    else this.planCapabilityReleases.delete(sessionId)
    try {
      previousRelease?.()
    } catch (error) {
      safeLogError('replaced Plan capability cleanup failed', {
        ...diagnosticErrorFields(error),
        sessionId
      })
    }
  }

  private releaseCommittedPlanCapability(sessionId: string): void {
    const release = this.planCapabilityReleases.get(sessionId)
    this.planCapabilityReleases.delete(sessionId)
    try {
      release?.()
    } catch (error) {
      safeLogError('committed Plan capability cleanup failed', {
        ...diagnosticErrorFields(error),
        sessionId
      })
    }
  }

  private releaseSessionCapabilities(
    sessionId: string,
    capabilityTokens = this.sessionCapabilityTokens.get(sessionId)
  ): void {
    // A startup that never acquired a credential has no authority to clear shared Session state.
    if (!capabilityTokens?.length) return
    try {
      const release =
        this.options.notebook?.releaseSessionCapabilities ??
        this.options.skillImport?.releaseSessionCapabilities
      release?.(sessionId, capabilityTokens)
    } catch (error) {
      safeLogError('release session capabilities failed', {
        ...diagnosticErrorFields(error),
        sessionId
      })
    }
  }
}
