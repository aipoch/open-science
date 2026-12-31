import type { ResolveSessionEnvironment } from './session-environment'
import { type SessionSecretRequestBroker, validSecretSelection } from '../session-secrets'
import type { PackageTurnState } from './package-turn-state'
import { resolveEnvName } from '@aipoch/environment'
import { normalizeKernelEnvironment } from './kernel-process-lifecycle.windows-posix'
import { MAX_ACP_MESSAGE_IMAGE_BYTES_PER_MESSAGE } from '../../shared/acp-image-contract'
import { extractPdfTextPages } from '../uploads/pdf-text-extraction'
import { renderPdfPagePreviews } from '../uploads/attachment-media'
import { imageArtifactContent } from '../image-model/contract'
import { isPixelLimitedRasterMimeType, readRasterImageDimensions } from '../raster-image-safety'
import type { ArtifactProducerInputScope } from '../managed-file-versions/read-port'
import type { ImageModelBinding } from '../../shared/image-model-settings'
import type { AuthorizedDirectoriesSnapshot } from '../local-fs/authorized-directories'
import { createHash, randomUUID } from 'node:crypto'
import { isAbsolute, relative, sep } from 'node:path'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import {
  NotebookExecutionStopError,
  isNotebookKernelStopResolved,
  notebookErrorRecovery
} from '../../shared/notebook-execution-error'
import { artifactSaveRequestSchema } from '../artifacts/save-request'
import type { NotebookRunInputFile } from '../../shared/notebook'
import {
  ImageModelError,
  ImageRequestConflictError,
  type ImageModelRequest,
  type ImageModelResult
} from '../image-model/contract'
import { z } from 'zod'
import { NotebookExecutionAdmissionError } from './execution-admission'
import { executionRecoveryContext, sessionCredentialNotice } from './execution-recovery'
import { markTrustedNotebookBindingPermissionPrompts } from './runtime-binding-admission'

import { computeProbeSnapshot, type ComputeHost, type ComputeHostDetails } from '@aipoch/compute'
import { type AgentComputeHostSummary } from '../../shared/compute'

import { createLogger, errorLogFields } from '@aipoch/diagnostics/node'
import {
  stripAgentsReservedParams,
  type TrustedCallingSession,
  type TrustedControlInvocationIdentity
} from '../../shared/agents-contract'
import type {
  ArtifactRpcCapabilityBinding,
  ArtifactRpcMethod,
  ArtifactVersionCoreProvenance,
  ArtifactVersionFile,
  ArtifactWriteReservation,
  ArtifactWriteSourceScope,
  CreateArtifactVersionRequest,
  ReleaseArtifactWriteReservationRequest,
  ReplayArtifactVersionRequest,
  ReserveArtifactWriteRequest,
  SaveArtifactVersionRequest
} from '../../shared/artifact-provenance'
import type { ArtifactFile } from '../../shared/artifacts'
import {
  createArtifactVersionLocator,
  parseArtifactVersionLocator
} from '../../shared/artifact-version-locator'
import { createNestedDelegateInvocationId } from '../../shared/delegated-caller-source'
import {
  AGENT_USER_CHOICE_REQUEST_CONTRACT,
  sanitizeAgentUserChoiceRequest,
  type AgentUserChoiceRequest,
  type AgentUserChoiceResult
} from '../../shared/elicitation'
import type { HostLineageGraph, HostLineageVersion } from '../../shared/host-lineage'
import { isCurrentInFlight } from '../../shared/in-flight-promise'
import {
  memoryAgentRememberRequestSchema,
  memoryAgentSearchRequestSchema,
  type MemoryAgentContext
} from '../../shared/memory'
import {
  NOTEBOOK_REPL_DEFAULT_TIMEOUT_MS,
  NOTEBOOK_RUN_CONNECTOR_ATTEMPT_LIMIT,
  NOTEBOOK_SHELL_DEFAULT_TIMEOUT_MS,
  NotebookBackgroundRunError,
  type NotebookExecutionRpcMethod,
  type NotebookRunProvenanceContext
} from '../../shared/notebook'
import type { HostArtifactCatalogItem } from '../../shared/project-files'
import { PlanCommandError } from '../../shared/session-plan/contract'
import { createUploadVersionReference, parseUploadVersionReference } from '../../shared/uploads'
import type {
  OpenWslTerminalRequest,
  SelectWslProfileRequest,
  WslPlatformInstallResult,
  WslSetupSnapshot,
  WslSetupStatus,
  WslSupportHandoff
} from '../../shared/wsl-setup'
import type { AuthenticatedDelegateCaller } from '../delegation/authenticated-delegate-caller'
import type { DurableDelegateRequest } from '../delegation/delegate-request-contract'
import {
  DELEGATION_INPUT_UNAVAILABLE_MESSAGE,
  assertDelegateInputShape,
  assertDelegateRequestShape
} from '../delegation/delegated-work-admission'
import type { DurableDelegatedWork } from '../delegation/durable-delegated-work-contract'
import { StructuredOutputError } from '../delegation/structured-output'
import {
  projectHostCapabilities,
  type HostCapabilityProjection
} from '../host-sdk/capability-projection'
import { parseCollectRpcCall, parseDelegateRpcCall } from '../host-sdk/delegate-contract'
import { hostSdkHelp } from '../host-sdk/help'
import {
  RecoverableLocalRpcListener,
  localRpcServerLogFields,
  type LocalRpcListenOptions
} from '../local-rpc-transport'
import type { MemoryService } from '../memory/service'
import type { ConnectorCallContext } from '../connectors/service'
import {
  LOCAL_RESOURCE_BUDGETS,
  PendingRequestBudget,
  PendingRequestLimitError,
  ResourceBudgetExceededError,
  readBoundedJsonBody
} from '../resource-budget'
import type {
  ConversationSkillImportRequest,
  ConversationSkillImporter
} from '../skills/conversation-import'
import { withDataRootWrite } from '../storage/migration-state'
import { isRecord } from '../value-guards'
import { NotebookControlCompletionCapturedError } from './execution-owner'
import type { HostLlmBatchItem, HostLlmCallInput, HostLlmResult } from './host-model-contract'
import type {
  HostViewImageBackend,
  HostViewImageBackendCaptureOptions,
  HostViewImageCaller,
  HostViewImageContext,
  HostViewImageServiceOptions,
  HostViewImageResult,
  TransientViewImage
} from './host-view-image-service'
import type {
  NotebookInputRegistry,
  NotebookInputRunLease,
  PreparedNotebookTurnInputs,
  RegisterNotebookTurnInputsRequest
} from './input-registry'
import {
  NOTEBOOK_LOCAL_RPC_METHODS,
  isNotebookLocalRpcMethod,
  markRuntimeBindingHostAdmission,
  opensNotebookInputRun,
  resolveNotebookLocalRpcHandler,
  type NotebookLocalRpcCapability
} from './local-rpc-notebook-adapter'
import {
  notebookExecutionProofHeader,
  type ManagedNotebookTurn,
  type NotebookRpcConnection
} from './mcp-server'
import {
  withNotebookExecutionIntent,
  notebookExecutionIntent,
  markNotebookExecutionIntent,
  NotebookExecutionIntent,
  type NotebookExecutionOriginScope,
  type NotebookExecutionIntentScope
} from './execution-intent'

const log = createLogger('notebook:local-rpc')
const MAX_COMPLETED_COMPUTE_SUBMISSIONS_PER_SESSION = 100
const MAX_CONTROL_INVOCATION_HISTORY = 256

type NotebookLocalRpcServerOptions = {
  token?: string
  host?: string
  requestBytes?: number
  now?: () => number
  sessionSecrets?: Pick<SessionSecretRequestBroker, 'request' | 'availableGrants' | 'select'>
  authorizedDirectories?: () => Promise<AuthorizedDirectoriesSnapshot>
  onSessionReleased?: (sessionId: string) => void
  isHostSkillsAvailable?: (sessionId: string) => boolean
  resolveSpecialistSkillIds?: (specialistId: string) => Promise<readonly string[]>
  transport?: LocalRpcListenOptions['transport']
  connectorService?: {
    errorCategory?(error: unknown): string | undefined
    call(
      server: string,
      method: string,
      args: Record<string, unknown>,
      context?: ConnectorCallContext,
      signal?: AbortSignal
    ): Promise<unknown>
  }
  memoryService?: Pick<
    MemoryService,
    'listCategoriesForAgent' | 'searchForAgent' | 'rememberForAgent'
  >
  isMemoryEnabledForSession?: (sessionId: string) => boolean | Promise<boolean>
  sessionMemorySignal?: (sessionId: string) => AbortSignal | undefined
  computeService?: {
    callCommand(
      context: { sessionId: string; projectId: string },
      providerId: string,
      cmd: string,
      intent: string,
      loginShell?: boolean,
      timeoutSeconds?: number,
      signal?: AbortSignal
    ): Promise<unknown>
    list(sessionId: string): Promise<ComputeHost[]>
    listHosts(sessionId: string): Promise<AgentComputeHostSummary[]>
    listRegistered(sessionId: string): Promise<AgentComputeHostSummary[]>
    listPreferred(sessionId: string): Promise<AgentComputeHostSummary[]>
    listCompute(sessionId: string): string[]
    getDetails(sessionId: string, providerId: string): Promise<ComputeHostDetails>
    appendDetails(
      sessionId: string,
      providerId: string,
      args: { text: string; author: 'agent' }
    ): Promise<void>
    replaceDetails(
      sessionId: string,
      providerId: string,
      args: { text: string; oldText: string; author: 'agent' }
    ): Promise<void>
    download(
      context: { sessionId: string; projectId: string },
      providerId: string,
      remotePath: string,
      dest: { kind: 'session-cache' },
      signal?: AbortSignal
    ): Promise<unknown>
    submitJob(
      context: { sessionId: string; projectId: string },
      providerId: string,
      intent: string,
      command: string,
      options: {
        environment?: string
        resourceRequest?: string
        inputs?: unknown[]
        outputManifest?: string
        harvestConfig?: string
        timeoutSeconds?: number
        workspaceCwd?: string
      },
      signal?: AbortSignal
    ): Promise<unknown>
    getJobStatus(
      context: { sessionId: string; projectId: string },
      providerId: string,
      jobId: string
    ): Promise<unknown>
    cancelJob(
      context: { sessionId: string; projectId: string },
      providerId: string,
      jobId: string
    ): Promise<unknown>
    getJobResult(
      context: { sessionId: string; projectId: string },
      providerId: string,
      jobId: string
    ): Promise<unknown>
    // Session-level concurrency control (Phase 3c, issue 05).
    setSessionConcurrencyLimit(sessionId: string, limit: number): Promise<void>
    getSessionConcurrencyStatus(sessionId: string): Promise<{
      session_limit: number | null
      active_count: number
      queued_count: number
      provider_ceilings: Record<string, number>
      queue_blocked_reason?: import('@aipoch/compute').ComputeQueueBlockedReason
    }>
  }
  skillImporter?: Pick<ConversationSkillImporter, 'request'>
  planService?: {
    call(input: {
      projectId: string
      sessionId: string
      operation: 'generate' | 'approve' | 'reject' | 'updateStepStatus'
      input?: unknown
      signal: AbortSignal
    }): Promise<unknown>
  }
  requestUserInput?: (request: AgentUserChoiceRequest) => Promise<AgentUserChoiceResult>
  artifactProvenance?: {
    saveVersion?(
      request: SaveArtifactVersionRequest,
      sourceScope: ArtifactWriteSourceScope,
      signal?: AbortSignal,
      onMetadataBytes?: (bytes: number) => void
    ): Promise<ArtifactVersionFile>
    createVersion(
      request: CreateArtifactVersionRequest,
      signal?: AbortSignal
    ): Promise<ArtifactVersionFile>
    replayVersion?(request: ReplayArtifactVersionRequest): Promise<ArtifactVersionFile | undefined>
    reserveWrite?(request: ReserveArtifactWriteRequest): Promise<ArtifactWriteReservation>
    releaseWriteReservation?(request: ReleaseArtifactWriteReservationRequest): Promise<void>
    releaseRunWriteReservations?(request: {
      projectId: string
      appSessionId: string
      artifactStorageSessionId: string
      artifactRunId: string
    }): Promise<void>
    releaseAllWriteReservations?(): Promise<void>
  }
  readImageArtifact?: (
    binding: Omit<ArtifactRpcCapabilityBinding, 'allowedMethods'>,
    invocationId: string
  ) => Promise<ArtifactVersionCoreProvenance | undefined>
  writeImageArtifact?: (
    binding: Omit<ArtifactRpcCapabilityBinding, 'allowedMethods'>,
    input: ReturnType<typeof imageArtifactContent>
  ) => Promise<ArtifactFile>
  imageModel?: {
    capture(
      selection?: ImageModelBinding
    ): (request: ImageModelRequest) => Promise<ImageModelResult>
  }
  inputRegistry?: Pick<NotebookInputRegistry, 'registerTurn' | 'getTurnInputs' | 'clearSession'> &
    Partial<
      Pick<
        NotebookInputRegistry,
        'openTurnContent' | 'openRun' | 'prepareTurn' | 'openRetainedInput' | 'findRetainedInput'
      >
    >
  hostArtifacts?: {
    list(options: unknown, context: { projectId: string; sessionId: string }): Promise<unknown>
    resolvePath(
      versionId: unknown,
      context: { projectId: string; sessionId: string }
    ): Promise<string>
  }
  delegationInputCatalog?: {
    readHostArtifactCatalog(request: {
      projectId: string
      versionId: string
      finalizedArtifactsOnly: true
    }): Promise<HostArtifactCatalogItem[]>
  }
  hostLineage?: {
    graph(
      versionId: unknown,
      options: unknown,
      context: { projectId: string; sessionId: string }
    ): Promise<HostLineageGraph>
    get(
      versionId: unknown,
      context: { projectId: string; sessionId: string }
    ): Promise<HostLineageVersion>
  }
  hostFrames?: {
    list(options: unknown, context: { projectId: string; sessionId: string }): Promise<unknown>
    get(
      frameId: unknown,
      options: unknown,
      context: { projectId: string; sessionId: string }
    ): Promise<unknown>
  }
  hostSessions?: {
    read?(
      sessionId: unknown,
      options: unknown,
      context: { projectId: string; sessionId: string; callerRole: 'main' }
    ): Promise<unknown>
    list(
      options: unknown,
      context: { projectId: string; sessionId: string; callerRole: 'main' }
    ): Promise<unknown>
    inspect(
      sessionId: unknown,
      context: { projectId: string; sessionId: string; callerRole: 'main' }
    ): Promise<unknown>
  }
  // host.agents control-plane SDK (issue 02): exposes the Specialist/catalog surface to the
  // JavaScript control-plane REPL via the extensible dispatcher. Never routed through host.mcp();
  // carries the trusted calling session identity captured outside the sandbox so switch()
  // (added later) cannot be forged. `read` is kept for backward compatibility and delegates to the
  // same dispatcher; the route calls it so existing wiring and tests stay green.
  agentsService?: {
    read(op: unknown, context: TrustedCallingSession): Promise<unknown>
    dispatch?(op: unknown, context: TrustedCallingSession): Promise<unknown>
  }
  delegatedWorkService?: Pick<DurableDelegatedWork, 'delegate'> &
    Partial<
      Pick<
        DurableDelegatedWork,
        | 'children'
        | 'collect'
        | 'stopChildren'
        | 'sendMessage'
        | 'messageReceipt'
        | 'resolveMessage'
        | 'submitOutput'
        | 'requestUserInput'
      >
    > &
    Readonly<{
      isDelegationAllowed?(session: { projectId: string; sessionId: string }): Promise<boolean>
    }>
  skillsService?: {
    dispatch(op: unknown, context: TrustedCallingSession): Promise<unknown>
  }
  hostModel?: {
    isLlmAvailable(): Promise<boolean>
    isCurrentModelAvailable(sessionId: string): Promise<boolean>
    isListModelsAvailable(): Promise<boolean>
    currentModel(sessionId: string): Promise<string>
    listModels(): Promise<readonly string[]>
    call(
      input: HostLlmCallInput,
      signal?: AbortSignal,
      context?: Readonly<{ projectId: string; sessionId: string }>
    ): Promise<HostLlmResult | readonly HostLlmBatchItem[]>
  }
  hostViewImage?: {
    isAvailable(context: HostViewImageCaller): Promise<boolean>
    stage(
      source: unknown,
      options: unknown,
      context: HostViewImageContext,
      prepareTrustedImage?: NonNullable<HostViewImageServiceOptions['prepareImage']>,
      resolveTrustedSource?: (path: string) => Promise<
        | {
            path: string
            size: number
            readRange(begin: number, end: number): Promise<Uint8Array>
            close(): Promise<void>
            verifyUnchanged(): Promise<void>
          }
        | undefined
      >
    ): Promise<HostViewImageResult>
    complete(
      controlInvocationId: string,
      signal?: AbortSignal
    ): Promise<readonly TransientViewImage[]>
    discard(controlInvocationId: string): void
    discardSession(sessionId: string): void
    shutdown(): void
  }
  wslSetup?: Readonly<{
    getStatus(): WslSetupStatus
    probe(): Promise<WslSetupSnapshot>
    createSupportHandoff(): Promise<WslSupportHandoff>
    installPlatform(): Promise<WslPlatformInstallResult>
    installRecommendedDistro(): Promise<WslSetupSnapshot>
    select(request: SelectWslProfileRequest): Promise<WslSetupSnapshot>
    selectAtRevision?(
      request: SelectWslProfileRequest,
      expectedRevision: number
    ): Promise<WslSetupSnapshot>
    openTerminal(request: OpenWslTerminalRequest): Promise<WslSetupSnapshot>
  }>
  wslSetupSessions?: Readonly<{ isBound(sessionId: string): Promise<boolean> }>
  wslSetupPreviewAvailable?: () => boolean
  openWslSetupPowerShellTerminal?: () => Promise<void>
}

type ArtifactRpcCapability = Omit<ArtifactRpcCapabilityBinding, 'allowedMethods'> & {
  allowedMethods: Set<ArtifactRpcMethod>
  expiresAt: number
  isOwnerActive?: () => boolean
  revoked: boolean
  inFlightRequests: number
  drainWaiters: Set<() => void>
  executeImage?: (request: ImageModelRequest) => Promise<ImageModelResult>
}

type NotebookRpcSessionBinding = {
  sessionId: string
  projectId?: string
  agentFrameId?: string
  memoryTools?: boolean
  delegatedWorkRole?: 'main' | 'delegate'
  delegatedWorkAttemptId?: string
  allowedMethods?: ReadonlySet<string>
  capabilityLifetime?: AbortController
  activeControlInvocation?: TrustedControlInvocationIdentity
  controlInvocations?: Map<
    string,
    {
      readonly identity: TrustedControlInvocationIdentity
      readonly intent?: NotebookExecutionIntent
      readonly credential?: string
      readonly connectorAttempts: Set<string>
      readonly recordInputRead?: (input: NotebookRunInputFile) => void
      active: boolean
      pdfReadAbortController: AbortController
    }
  >
  executionCwd?: string
  isControl?: true
  executionReady?: boolean
  managedProofs?: Map<
    string,
    NotebookExecutionAuthorization & {
      method: NotebookExecutionRpcMethod
      turn: BoundArtifactTurn | NonNullable<NotebookRpcSessionBinding['delegatedNotebook']>
    }
  >
  dispatchScoped?: boolean
  dispatchArtifactTurn?: BoundArtifactTurn
  executionIntent?: NotebookExecutionIntent
  delegatedNotebook?: {
    viewImageBackend?: HostViewImageBackend
    permissionPrompts?: 'none'
    attemptId: string
    workspaceCwd: string
    provenanceContext: NotebookRunProvenanceContext
    isAttemptWritable: () => boolean | Promise<boolean>
    revoked: boolean
    inFlightRequests: number
    drainWaiters: Set<() => void>
  }
}

type NotebookExecutionAuthorization = Readonly<{
  executionInvocationId: string
  toolCallId: string
  promptMessageId: string
  inputFingerprint: string
}>

type ActiveArtifactTurnBinding = Readonly<{
  packageState?: PackageTurnState
  artifactRunId?: string
  ownerExecutionId: string
  projectId: string
  provenanceContext: NotebookRunProvenanceContext
}>

type DelegatedNotebookConnectionRequest = Readonly<{
  viewImageBackend?: HostViewImageBackend
  permissionPrompts?: 'none'
  executionIntent?: NotebookExecutionIntent
  projectId: string
  sessionId: string
  rootFrameId: string
  agentFrameId: string
  attemptId: string
  messageBranchId: string
  runtimeSegmentId: string
  promptMessageId: string
  workspaceCwd: string
  isAttemptWritable(): boolean | Promise<boolean>
}>

type DelegatedNotebookConnection = NotebookRpcConnection & {
  refreshExecutionIntent(intent: NotebookExecutionIntent): Promise<NotebookRpcConnection>
  revoke(): Promise<void>
}

const installRequestKey = (params: Record<string, unknown>): string =>
  JSON.stringify([
    params.language,
    params.environment,
    params.packages,
    params.operation ?? 'install',
    params.usePip === true,
    params.installer,
    params.channels ?? []
  ])

// A changed version or uninstall invalidates only requests for the affected packages.
// Switching a binding changes the implicit target, leaving explicitly named environments alone.
const recordPackageMutation = (
  state: PackageTurnState,
  method: string,
  params: Record<string, unknown>
): void => {
  const bindingChanged = method === 'bindRuntime' || method === 'switchRuntime'
  if (!bindingChanged && method !== 'managePackages') return
  const target = JSON.stringify([params.language, params.environment])
  const packages = Array.isArray(params.packages)
    ? params.packages.map((spec: string) => {
        const unqualified = spec.trim().split('::').at(-1) ?? spec
        const name = unqualified.match(/^[A-Za-z0-9_./-]+/u)?.[0] ?? unqualified
        return params.language === 'python' ? name.toLowerCase().replace(/[-_.]+/gu, '-') : name
      })
    : []
  state.successfulInstalls ??= new Map()
  const installs = state.successfulInstalls
  for (const [key, previous] of installs) {
    if (previous.target !== target) continue
    if (bindingChanged || previous.packages.some((name) => packages.includes(name))) {
      installs.delete(key)
    }
  }
  if (!bindingChanged && params.operation !== 'uninstall') {
    installs.set(installRequestKey(params), { target, packages })
  }
}

// A kernel refusal ends automatic recovery for this language until the next user turn.
const blockedByPackageRefusal = (
  turn: PackageTurnState | undefined,
  method: string,
  params: Record<string, unknown>
): boolean => {
  const refused = turn?.refusedPackageLanguages
  if (!refused) return false
  if (
    method === 'restart' &&
    (params.language === 'python' || params.language === 'r') &&
    typeof params.environment === 'string'
  ) {
    const blocked = refused.get(params.language)
    if (blocked) {
      const requested = resolveEnvName(params.language, params.environment)
      return normalizeKernelEnvironment(requested) === normalizeKernelEnvironment(blocked)
    }
  }
  if (method === 'shutdown') return true
  if (method === 'restart' && params.kernel !== 'repl' && !params.language) return true
  return (
    ['restart', 'managePackages', 'switchRuntime', 'bindRuntime'].includes(method) &&
    typeof params.language === 'string' &&
    refused.has(params.language)
  )
}

type BoundArtifactTurn = ActiveArtifactTurnBinding & {
  packageState: PackageTurnState
  pendingRequests: Map<Promise<void>, string>
  stopFailure?: NotebookExecutionStopError
  // Keep every failure identity: a newer epoch must not hide an older unresolved process.
  kernelStopFailures?: Set<NotebookExecutionStopError>
}

type NotebookRpcRequestLifecycle = {
  request: IncomingMessage
  response: ServerResponse
  disconnect: AbortController
  bodyComplete: boolean
  foregroundTurn?: { sessionId: string; binding: BoundArtifactTurn }
  settled: Promise<void>
  settle(): void
  method?: string
  preserveProviderStoppedWork?: () => boolean
}

type NotebookRpcServerLifecycle = {
  server: Server
  closing: boolean
  activeRequests: Set<NotebookRpcRequestLifecycle>
}

class RpcHttpError extends Error {
  constructor(
    readonly statusCode: number,
    message: string
  ) {
    super(message)
  }
}

// Only wrap synchronous request parsers, never an owner/service call: an internal schema or JSON
// failure must remain a server error rather than being blamed on the caller.
const parseRpcParams = <Result>(parse: () => Result): Result => {
  try {
    return parse()
  } catch (error) {
    throw new RpcHttpError(400, error instanceof Error ? error.message : String(error))
  }
}

class BackgroundHostMethodUnsafeError extends RpcHttpError {
  readonly detail: Readonly<{
    code: 'BACKGROUND_HOST_METHOD_UNSAFE'
    method: string
    retryable: false
    hint: string
  }>

  constructor(method: string) {
    super(409, `${method} is not safe for background REPL execution.`)
    this.detail = {
      code: 'BACKGROUND_HOST_METHOD_UNSAFE',
      method,
      retryable: false,
      hint: 'Run this Host SDK operation in foreground repl_execute.'
    }
  }
}

const ARTIFACT_RPC_METHODS = new Set<ArtifactRpcMethod>([
  'artifactSaveVersion',
  'imageGenerate',
  'artifactReserveWrite',
  'artifactReleaseWrite',
  'artifactCreateVersion',
  'artifactReplayVersion'
])

const imageGenerateRequestSchema = z.object({
  operation: z.enum(['generate', 'edit']),
  prompt: z.string().trim().min(1).max(32_000),
  idempotencyKey: z.string().trim().min(1).max(256),
  filename: z.string().trim().min(1).max(256).optional(),
  options: z.unknown().optional(),
  source: z
    .object({
      projectId: z.string().min(1),
      sourceKind: z.enum(['upload-version', 'artifact-version']),
      sourceFileId: z.string().min(1),
      inputFileVersionId: z.string().min(1)
    })
    .strict()
    .optional()
})

// Live turn-owned capabilities follow their owner, including long executions. Capabilities issued
// without an owner remain time-bounded; all capabilities still support explicit revoke and drain.
const DEFAULT_ARTIFACT_RPC_CAPABILITY_TTL_MS = 2 * 60 * 60 * 1_000
// Let ordinary RPCs that are already producing a result drain before forcing the transport closed.
// This remains comfortably inside the application module's one-second disposal budget.
const LOCAL_RPC_CLOSE_GRACE_MS = 100
const CONTROL_RPC_METHODS = new Set([
  'capabilitiesCall',
  'artifactsCall',
  'lineageCall',
  'framesCall',
  'sessionsCall',
  'mcpCall',
  'computeCall',
  'agentsCall',
  'hostSdkHelp',
  'delegatedWorkCall',
  'skillsCall',
  'llmCall',
  'currentModelCall',
  'listModelsCall',
  'viewImageCall',
  'readPdfPageCall',
  'requestUserInput',
  'listAuthorizedDirectories',
  'memoryListCategories',
  'memorySearch',
  'memoryRemember'
])
const MEMORY_RPC_METHODS = new Set(['memoryListCategories', 'memorySearch', 'memoryRemember'])
const NOTEBOOK_EXECUTION_METHODS = new Set([
  'requestSessionSecret',
  'beginCodeCell',
  'execute',
  'runCell',
  'executeControl',
  'executeShell',
  'restart',
  'bindRuntime',
  'switchRuntime',
  'managePackages'
])
const startsNotebookExecution = (method: string, params: Record<string, unknown>): boolean =>
  NOTEBOOK_EXECUTION_METHODS.has(method) ||
  (method === 'manageEnvironments' && params.action !== 'list')
const DELEGATED_CONTROL_RPC_METHODS = new Set([
  ...[...CONTROL_RPC_METHODS].filter((method) => !MEMORY_RPC_METHODS.has(method)),
  'delegatedOutputCall'
])
const SKILL_IMPORT_RPC_METHODS = new Set(['skillImport'])
const PLAN_RPC_METHODS = new Set(['planCall'])
const WSL_SETUP_RPC_METHODS = new Set([
  'wslSetupDiagnostics',
  'wslSetupInstallPlatform',
  'wslSetupInstallRecommendedDistro',
  'wslSetupSelectProfile',
  'wslSetupOpenTerminal'
])

const RPC_METHODS = new Set<string>([
  'requestSessionSecret',
  ...NOTEBOOK_LOCAL_RPC_METHODS,
  ...CONTROL_RPC_METHODS,
  ...ARTIFACT_RPC_METHODS,
  ...SKILL_IMPORT_RPC_METHODS,
  ...PLAN_RPC_METHODS,
  ...WSL_SETUP_RPC_METHODS,
  'delegatedOutputCall',
  'resolveNotebookInput'
])

const isArtifactRpcMethod = (method: string): method is ArtifactRpcMethod =>
  ARTIFACT_RPC_METHODS.has(method as ArtifactRpcMethod)

// Narrows parsed JSON into a plain object before dispatching RPC params.
// Session, prompt, method, and one-shot ownership are checked separately. This digest binds the
// authorization to executable input so a racing same-method request cannot take another Tool's join.
const notebookExecutionInputFingerprint = (
  method: NotebookExecutionRpcMethod,
  rawInput: unknown
): string | undefined => {
  const outer = isRecord(rawInput) ? rawInput : undefined
  const input = isRecord(outer?.arguments) ? outer.arguments : outer
  const executable = input?.[method === 'executeShell' ? 'command' : 'code']
  if (typeof executable !== 'string') return undefined
  const timeoutMs =
    method === 'executeControl'
      ? typeof input?.timeoutMs === 'number'
        ? input.timeoutMs
        : NOTEBOOK_REPL_DEFAULT_TIMEOUT_MS
      : method === 'executeShell'
        ? typeof input?.timeoutMs === 'number'
          ? input.timeoutMs
          : NOTEBOOK_SHELL_DEFAULT_TIMEOUT_MS
        : null
  // Match host request normalization: omission and [] are equivalent, duplicates collapse, and
  // first-request order remains significant because it is also skill initialization order.
  const kernelSkillIds =
    method !== 'execute' || input?.kernelSkillIds === undefined
      ? []
      : Array.isArray(input.kernelSkillIds) &&
          input.kernelSkillIds.every((skillId): skillId is string => typeof skillId === 'string')
        ? [...new Set(input.kernelSkillIds)]
        : undefined
  if (kernelSkillIds === undefined) return undefined
  const artifactVersionInputs =
    method !== 'execute' || input?.artifactVersionInputs === undefined
      ? []
      : Array.isArray(input.artifactVersionInputs) &&
          input.artifactVersionInputs.every(
            (versionId): versionId is string => typeof versionId === 'string'
          )
        ? [...new Set(input.artifactVersionInputs)]
        : undefined
  if (artifactVersionInputs === undefined) return undefined

  return createHash('sha256')
    .update(
      JSON.stringify([
        method,
        executable,
        input?.requiredEnvVars ?? [],
        timeoutMs,
        method === 'execute' && typeof input?.language === 'string'
          ? input.language.toLowerCase()
          : method === 'execute'
            ? 'python'
            : null,
        method === 'execute' && typeof input?.cellId === 'string' ? input.cellId : null,
        input?.background === true,
        kernelSkillIds,
        artifactVersionInputs
      ])
    )
    .digest('hex')
}

// Managed MCP sends flat tool inputs. The wider local RPC also accepts legacy
// envelopes and per-cell overrides that notebook_execute never offers for approval.
const managedExecutionFingerprint = (
  method: NotebookExecutionRpcMethod,
  input: unknown
): string | undefined => {
  if (!isRecord(input) || 'arguments' in input) return undefined
  if (method === 'execute' && ('timeoutMs' in input || 'environment' in input)) return undefined
  return notebookExecutionInputFingerprint(method, input)
}

// Writes one JSON response with an explicit HTTP status code.
const writeJson = (response: ServerResponse, statusCode: number, payload: unknown): void => {
  response.writeHead(statusCode, { 'content-type': 'application/json' })
  response.end(`${JSON.stringify(payload)}\n`)
}

const closeRequestAfterResponse = (request: IncomingMessage, response: ServerResponse): void => {
  response.shouldKeepAlive = false
  if (!response.headersSent) response.setHeader('connection', 'close')
  if (response.writableFinished) request.destroy()
  else response.once('finish', () => request.destroy())
}

// Hosts an authenticated app-local bridge between MCP stdio tools and the runtime service. The wire
// protocol is HTTP/JSON; Windows carries it over a named pipe instead of loopback TCP.
class NotebookLocalRpcServer {
  private readonly sessionSecrets: NotebookLocalRpcServerOptions['sessionSecrets']
  private readonly authorizedDirectories: NotebookLocalRpcServerOptions['authorizedDirectories']
  private readonly token: string
  private readonly host: string
  private readonly requestBytes: number
  private readonly now: () => number
  private readonly onSessionReleased: NotebookLocalRpcServerOptions['onSessionReleased']
  private readonly isHostSkillsAvailable: NotebookLocalRpcServerOptions['isHostSkillsAvailable']
  private readonly transport: NotebookLocalRpcServerOptions['transport']
  private readonly connectorService: NotebookLocalRpcServerOptions['connectorService']
  private readonly memoryService: NotebookLocalRpcServerOptions['memoryService']
  private readonly isMemoryEnabledForSession: NotebookLocalRpcServerOptions['isMemoryEnabledForSession']
  private readonly sessionMemorySignal: NotebookLocalRpcServerOptions['sessionMemorySignal']
  private readonly computeService: NotebookLocalRpcServerOptions['computeService']
  private readonly skillImporter: NotebookLocalRpcServerOptions['skillImporter']
  private readonly planService: NotebookLocalRpcServerOptions['planService']
  private readonly requestUserInput: NotebookLocalRpcServerOptions['requestUserInput']
  private readonly artifactProvenance: NotebookLocalRpcServerOptions['artifactProvenance']
  private readonly readImageArtifact: NotebookLocalRpcServerOptions['readImageArtifact']
  private readonly writeImageArtifact: NotebookLocalRpcServerOptions['writeImageArtifact']
  private readonly imageModel: NotebookLocalRpcServerOptions['imageModel']
  private readonly inputRegistry: NotebookLocalRpcServerOptions['inputRegistry']
  private readonly hostArtifacts: NotebookLocalRpcServerOptions['hostArtifacts']
  private readonly delegationInputCatalog: NotebookLocalRpcServerOptions['delegationInputCatalog']
  private readonly hostLineage: NotebookLocalRpcServerOptions['hostLineage']
  private readonly hostFrames: NotebookLocalRpcServerOptions['hostFrames']
  private readonly hostSessions: NotebookLocalRpcServerOptions['hostSessions']
  private readonly agentsService: NotebookLocalRpcServerOptions['agentsService']
  private readonly delegatedWorkService: NotebookLocalRpcServerOptions['delegatedWorkService']
  private readonly skillsService: NotebookLocalRpcServerOptions['skillsService']
  private readonly hostModel: NotebookLocalRpcServerOptions['hostModel']
  private readonly hostViewImage: NotebookLocalRpcServerOptions['hostViewImage']
  private readonly wslSetup: NotebookLocalRpcServerOptions['wslSetup']
  private readonly wslSetupSessions: NotebookLocalRpcServerOptions['wslSetupSessions']
  private readonly wslSetupPreviewAvailable: NotebookLocalRpcServerOptions['wslSetupPreviewAvailable']
  private readonly openWslSetupPowerShellTerminal: NotebookLocalRpcServerOptions['openWslSetupPowerShellTerminal']
  private readonly resolveSpecialistSkillIds: NotebookLocalRpcServerOptions['resolveSpecialistSkillIds']
  private server: Server | undefined
  private serverLifecycle: NotebookRpcServerLifecycle | undefined
  private listener: RecoverableLocalRpcListener | undefined
  private closePromise: Promise<void> | undefined
  private readonly sessionAliases = new Map<string, string>()
  private readonly sessionRpcCapabilities = new Map<string, NotebookRpcSessionBinding>()
  private readonly sessionRpcTokens = new Map<string, string>()
  // In issuance order so publishing a replacement never retires a newer pending connection.
  private readonly skillImportTokenOwners = new Map<string, string>()
  private readonly planRpcTokens = new Map<string, Set<string>>()
  // The session → Specialist relationship is established by the ACP runtime, not supplied by the
  // notebook process. Keeping it here prevents an agent from selecting another Specialist's scope
  // by forging an RPC parameter.
  private readonly sessionSpecialists = new Map<string, string>()
  // One cancellation scope per authenticated producer, rotated with its task or capability.
  private readonly codeWriteProducers = new Map<
    string,
    { sessionId: string; controller: AbortController }
  >()

  private readonly activeArtifactTurnBindings = new Map<string, BoundArtifactTurn>()
  // Routing may advance before an older execution finishes draining. Keep its outcome until its
  // owner clears it, including failures recorded after the HTTP request has already settled.
  private readonly artifactTurnBindingsByExecution = new Map<
    string,
    Map<string, BoundArtifactTurn>
  >()
  private readonly activeInputRunLeases = new Map<string, Set<NotebookInputRunLease>>()
  private readonly inputRunLeaseIds = new WeakMap<NotebookInputRunLease, string>()
  private static readonly artifactRequestBudget = new PendingRequestBudget()
  private readonly artifactRpcCapabilities = new Map<string, ArtifactRpcCapability>()
  private readonly drainingArtifactRpcCapabilities = new Map<string, Promise<void>>()
  private readonly generatedImagePreviews = new Map<
    string,
    { artifactId: string; capability: ArtifactRpcCapability }
  >()
  private readonly imageGenerationInvocations = new Map<
    string,
    { fingerprint: string; result: Promise<unknown>; recheck?: boolean }
  >()
  private readonly runtimeBindingAdmissions = new Map<
    string,
    Map<
      string,
      {
        promptMessageId: string
        language: string
        runtimeId: string
        agentFrameId: string
        attemptId?: string
      }
    >
  >()
  private readonly executionAuthorizations = new Map<
    string,
    Map<NotebookExecutionRpcMethod, NotebookExecutionAuthorization | 'ambiguous'>
  >()
  // Retains claimed durable execution authorizations for the active prompt so a lost HTTP response
  // can retry the exact request with the same submission identity. Each execution lifecycle remains
  // a separate owner; a newly authorized call takes precedence and turn/session teardown clears both.
  private readonly claimedDurableExecutionAuthorizations = new Map<
    string,
    Map<NotebookExecutionRpcMethod, NotebookExecutionAuthorization>
  >()
  private readonly consumedExecutionToolCalls = new Map<string, Set<string>>()
  private readonly computeSubmissionInvocations = new Map<
    string,
    Map<string, { fingerprint: string; submission: Promise<unknown>; completed: boolean }>
  >()

  constructor(
    private readonly service: NotebookLocalRpcCapability,
    options: NotebookLocalRpcServerOptions = {}
  ) {
    this.sessionSecrets = options.sessionSecrets
    this.authorizedDirectories = options.authorizedDirectories
    this.token = options.token ?? randomUUID()
    this.host = options.host ?? '127.0.0.1'
    this.requestBytes = options.requestBytes ?? LOCAL_RESOURCE_BUDGETS.requestBytes
    this.now = options.now ?? Date.now
    this.onSessionReleased = options.onSessionReleased
    this.isHostSkillsAvailable = options.isHostSkillsAvailable
    this.resolveSpecialistSkillIds = options.resolveSpecialistSkillIds
    this.transport = options.transport
    this.connectorService = options.connectorService
    this.memoryService = options.memoryService
    this.isMemoryEnabledForSession = options.isMemoryEnabledForSession
    this.sessionMemorySignal = options.sessionMemorySignal
    this.computeService = options.computeService
    this.skillImporter = options.skillImporter
    this.planService = options.planService
    this.requestUserInput = options.requestUserInput
    this.artifactProvenance = options.artifactProvenance
    this.readImageArtifact = options.readImageArtifact
    this.writeImageArtifact = options.writeImageArtifact
    this.imageModel = options.imageModel
    this.inputRegistry = options.inputRegistry
    this.hostArtifacts = options.hostArtifacts
    this.delegationInputCatalog = options.delegationInputCatalog
    this.hostLineage = options.hostLineage
    this.hostFrames = options.hostFrames
    this.hostSessions = options.hostSessions
    this.agentsService = options.agentsService
    this.delegatedWorkService = options.delegatedWorkService
    this.skillsService = options.skillsService
    this.hostModel = options.hostModel
    this.hostViewImage = options.hostViewImage
    this.wslSetup = options.wslSetup
    this.wslSetupSessions = options.wslSetupSessions
    this.wslSetupPreviewAvailable = options.wslSetupPreviewAvailable
    this.openWslSetupPowerShellTerminal = options.openWslSetupPowerShellTerminal
  }

  issueArtifactRunCapability(
    binding: ArtifactRpcCapabilityBinding,
    ttlMs = DEFAULT_ARTIFACT_RPC_CAPABILITY_TTL_MS,
    isOwnerActive?: () => boolean
  ): string {
    if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
      throw new Error('Artifact RPC capability lifetime must be positive.')
    }
    const executeImage = binding.allowedMethods?.includes('imageGenerate')
      ? this.imageModel?.capture.bind(this.imageModel)
      : undefined
    const token = randomUUID()
    this.artifactRpcCapabilities.set(token, {
      ...binding,
      sourceScope: binding.sourceScope
        ? {
            ...binding.sourceScope,
            allowedImportRoots: [...binding.sourceScope.allowedImportRoots]
          }
        : undefined,
      messageBranchAncestry: binding.messageBranchAncestry
        ? [...binding.messageBranchAncestry]
        : undefined,
      messageAncestry: binding.messageAncestry ? [...binding.messageAncestry] : undefined,
      allowedMethods: new Set(binding.allowedMethods ?? ['artifactSaveVersion']),
      executeImage: executeImage?.(),
      expiresAt: this.now() + ttlMs,
      isOwnerActive,
      revoked: false,
      inFlightRequests: 0,
      drainWaiters: new Set()
    })
    return token
  }

  captureImageGenerationPreviewScope(request: {
    projectId: string
    sessionId: string
    artifactId: string
    versionId: string
  }): ArtifactProducerInputScope | undefined {
    const entry = this.generatedImagePreviews.get(request.versionId)
    if (
      !entry ||
      entry.artifactId !== request.artifactId ||
      entry.capability.projectId !== request.projectId ||
      entry.capability.appSessionId !== request.sessionId
    )
      return undefined
    const capability = entry.capability
    const turn = this.activeArtifactTurnBindings.get(request.sessionId)
    if (
      !turn ||
      turn.projectId !== request.projectId ||
      turn.artifactRunId !== capability.artifactRunId ||
      (
        [
          'rootFrameId',
          'agentFrameId',
          'messageBranchId',
          'runtimeSegmentId',
          'promptMessageId'
        ] as const
      ).some((key) => turn.provenanceContext[key] !== capability[key])
    )
      return undefined
    const assertActive = (): void => {
      this.assertImageGenerationActive(capability)
      if (this.activeArtifactTurnBindings.get(request.sessionId) !== turn)
        throw new Error('Image preview producer turn is no longer active.')
    }
    assertActive()
    return {
      appSessionId: capability.appSessionId,
      artifactRunId: capability.artifactRunId,
      rootFrameId: capability.rootFrameId,
      agentFrameId: capability.agentFrameId,
      messageBranchId: capability.messageBranchId,
      runtimeSegmentId: capability.runtimeSegmentId,
      promptMessageId: capability.promptMessageId,
      assertActive
    }
  }

  async revokeArtifactRunCapability(token: string): Promise<void> {
    const draining = this.drainingArtifactRpcCapabilities.get(token)
    if (draining) return draining

    const capability = this.artifactRpcCapabilities.get(token)
    this.artifactRpcCapabilities.delete(token)
    if (!capability) return
    capability.revoked = true
    for (const [versionId, entry] of this.generatedImagePreviews) {
      if (entry.capability === capability) this.generatedImagePreviews.delete(versionId)
    }
    for (const key of this.imageGenerationInvocations.keys()) {
      if (key.startsWith(`${capability.artifactRunId}\0`))
        this.imageGenerationInvocations.delete(key)
    }
    const releaseReservations = (): Promise<void> =>
      this.artifactProvenance?.releaseRunWriteReservations?.({
        projectId: capability.projectId,
        appSessionId: capability.appSessionId,
        artifactStorageSessionId: capability.artifactStorageSessionId,
        artifactRunId: capability.artifactRunId
      }) ?? Promise.resolve()
    if (capability.inFlightRequests === 0) {
      await releaseReservations()
      return
    }

    const drain = new Promise<void>((resolve) => {
      capability.drainWaiters.add(resolve)
    })
    this.drainingArtifactRpcCapabilities.set(token, drain)
    void drain.then(() => {
      if (this.drainingArtifactRpcCapabilities.get(token) === drain) {
        this.drainingArtifactRpcCapabilities.delete(token)
      }
    })
    await drain
    await releaseReservations()
  }

  // Starts the server once on an ephemeral port and returns the connection details for MCP env.
  async ensureStarted(): Promise<NotebookRpcConnection> {
    if (this.closePromise) await this.closePromise
    if (!this.listener) {
      const server = createServer((request, response) => {
        void this.handleRequest(lifecycle, request, response)
      })
      const lifecycle: NotebookRpcServerLifecycle = {
        server,
        closing: false,
        activeRequests: new Set()
      }
      this.server = server
      this.serverLifecycle = lifecycle
      log.info('notebook RPC server starting', {
        transport: this.transport ?? (process.platform === 'win32' ? 'pipe' : 'tcp'),
        listening: server.listening
      })
      server.on('listening', () =>
        log.info('notebook RPC server listening', localRpcServerLogFields(server))
      )
      this.listener = new RecoverableLocalRpcListener(
        server,
        {
          name: 'notebook-rpc',
          host: this.host,
          transport: this.transport
        },
        (error) =>
          log.error('notebook RPC server failed to listen', {
            ...localRpcServerLogFields(server),
            ...errorLogFields(error)
          })
      )
    }
    const listener = this.listener
    const connection = await listener.ensureListening()
    if (this.listener !== listener) throw new Error('Notebook RPC server was closed.')
    return { ...connection, token: this.token }
  }

  // Stops the local HTTP server without touching notebook history or runtime state.
  close(): Promise<void> {
    if (this.closePromise) return this.closePromise
    const lifecycle = this.serverLifecycle
    const server = lifecycle?.server ?? this.server

    this.server = undefined
    this.serverLifecycle = undefined
    const binding = this.listener?.stopRecovery()
    this.listener = undefined
    this.artifactRpcCapabilities.clear()
    this.generatedImagePreviews.clear()
    this.imageGenerationInvocations.clear()
    for (const binding of this.sessionRpcCapabilities.values()) {
      if (binding.activeControlInvocation) {
        this.hostViewImage?.discard(binding.activeControlInvocation.toolInvocationId)
      }
      this.hostViewImage?.discardSession(binding.sessionId)
    }
    this.cancelCodeWriteProducers()
    this.sessionRpcCapabilities.clear()
    this.hostViewImage?.shutdown()
    this.sessionRpcTokens.clear()
    this.skillImportTokenOwners.clear()
    this.runtimeBindingAdmissions.clear()
    this.executionAuthorizations.clear()
    this.claimedDurableExecutionAuthorizations.clear()
    this.consumedExecutionToolCalls.clear()
    this.computeSubmissionInvocations.clear()

    if (!server || !lifecycle) {
      return this.artifactProvenance?.releaseAllWriteReservations?.() ?? Promise.resolve()
    }

    lifecycle.closing = true

    const connection = localRpcServerLogFields(server)
    let beginClose!: () => void
    let forceCloseTimer: ReturnType<typeof setTimeout> | undefined
    const operation = new Promise<void>((resolve, reject) => {
      beginClose = () => {
        for (const active of lifecycle.activeRequests) {
          if (!active.bodyComplete) {
            active.disconnect.abort()
            active.request.destroy()
            active.response.destroy()
          } else if (active.method === 'planCall') {
            active.disconnect.abort()
          }
        }
        forceCloseTimer = setTimeout(() => {
          for (const active of lifecycle.activeRequests) {
            active.disconnect.abort()
            active.request.destroy()
            active.response.destroy()
          }
          // A socket with incomplete HTTP headers has not emitted `request` and therefore is absent
          // from activeRequests. Force-close the server's remaining connections so malformed or
          // stalled clients cannot hold shutdown open past the grace window.
          server.closeAllConnections()
        }, LOCAL_RPC_CLOSE_GRACE_MS)
        log.info('notebook RPC server stopping', connection)
        try {
          server.close((error) => {
            if (forceCloseTimer) clearTimeout(forceCloseTimer)
            if (error && (error as NodeJS.ErrnoException).code !== 'ERR_SERVER_NOT_RUNNING')
              reject(error)
            else {
              log.info('notebook RPC server stopped', {
                ...connection,
                listening: server.listening
              })
              resolve()
            }
          })
          server.closeIdleConnections()
        } catch (error) {
          if (forceCloseTimer) clearTimeout(forceCloseTimer)
          reject(error)
        }
      }
    })
    const operationWithReservationCleanup = operation.finally(() =>
      this.artifactProvenance?.releaseAllWriteReservations?.()
    )
    const ownedClose = operationWithReservationCleanup.finally(() => {
      if (forceCloseTimer) clearTimeout(forceCloseTimer)
      if (this.closePromise === ownedClose) this.closePromise = undefined
    })
    this.closePromise = ownedClose
    if (binding) void binding.then(beginClose)
    else beginClose()
    return ownedClose
  }

  // Remembers the final ACP session id for notebook aliases created before session start.
  registerSessionAlias(aliasSessionId: string, sessionId: string): void {
    this.sessionAliases.set(aliasSessionId, sessionId)
    const activeRootContext = this.activeArtifactTurnBindings.get(sessionId)?.provenanceContext
    const canonicalRootFrameId =
      activeRootContext && activeRootContext.agentFrameId === activeRootContext.rootFrameId
        ? activeRootContext.agentFrameId
        : `root-frame-${sessionId}`

    // Root capabilities are created before the provider returns the canonical app Session id, and
    // the provider retains the original Agent-facing MCP route. Adopt only their exact provisional
    // root Frame alongside the Session alias; delegated child capabilities have independent durable
    // Frame ownership and are never rewritten here.
    for (const binding of this.sessionRpcCapabilities.values()) {
      if (
        binding.delegatedNotebook ||
        (binding.allowedMethods && binding.allowedMethods !== CONTROL_RPC_METHODS) ||
        binding.sessionId !== aliasSessionId ||
        binding.agentFrameId !== `root-frame-${aliasSessionId}`
      ) {
        continue
      }
      if (binding.projectId) {
        this.service.adoptExecutionIntentScope?.(
          { projectId: binding.projectId, sessionId: aliasSessionId },
          sessionId
        )
      }
      binding.sessionId = sessionId
      binding.agentFrameId = canonicalRootFrameId
    }
  }

  private resolveSessionCapabilityOwners(sessionId: string): Set<string> {
    const ownedSessionIds = new Set([sessionId])

    // Alias chains are not expected, but computing the small transitive closure keeps rotation and
    // revocation correct if an adopted session is ever remapped more than once.
    let foundAlias = true
    while (foundAlias) {
      foundAlias = false
      for (const [aliasSessionId, targetSessionId] of this.sessionAliases) {
        if (!ownedSessionIds.has(aliasSessionId) && !ownedSessionIds.has(targetSessionId)) continue
        if (!ownedSessionIds.has(aliasSessionId)) {
          ownedSessionIds.add(aliasSessionId)
          foundAlias = true
        }
        if (!ownedSessionIds.has(targetSessionId)) {
          ownedSessionIds.add(targetSessionId)
          foundAlias = true
        }
      }
    }

    return ownedSessionIds
  }

  private codeWriteProducerSignal(token: string, sessionId: string): AbortSignal {
    let producer = this.codeWriteProducers.get(token)
    if (!producer) {
      producer = { sessionId, controller: new AbortController() }
      this.codeWriteProducers.set(token, producer)
    }
    return producer.controller.signal
  }

  private cancelCodeWriteProducers(sessionId?: string): void {
    for (const [token, producer] of this.codeWriteProducers) {
      const owner = this.sessionAliases.get(producer.sessionId) ?? producer.sessionId
      if (sessionId !== undefined && owner !== sessionId) continue
      // A child Attempt owns its connection independently of the Main task lifecycle.
      if (
        sessionId !== undefined &&
        this.sessionRpcCapabilities.get(token)?.delegatedWorkRole === 'delegate'
      )
        continue
      producer.controller.abort()
      this.codeWriteProducers.delete(token)
    }
  }

  private revokeSessionCapability(token: string, preserveDispatchedWork = false): void {
    const capability = this.sessionRpcCapabilities.get(token)
    if (!preserveDispatchedWork) capability?.capabilityLifetime?.abort()
    if (capability?.agentFrameId) {
      this.releaseRuntimeBindingAdmissions(
        capability.sessionId,
        capability.agentFrameId,
        capability.delegatedNotebook?.attemptId
      )
    }
    if (!preserveDispatchedWork) this.codeWriteProducers.get(token)?.controller.abort()
    this.codeWriteProducers.delete(token)
    this.sessionRpcCapabilities.delete(token)
  }

  private revokeAgentSessionCapabilities(sessionId: string): void {
    for (const ownedSessionId of this.resolveSessionCapabilityOwners(sessionId)) {
      const token = this.sessionRpcTokens.get(ownedSessionId)
      if (token) this.revokeSessionCapability(token)
      this.sessionRpcTokens.delete(ownedSessionId)
    }
  }

  private revokeSkillImportSessionCapabilities(sessionId: string, beforeToken?: string): void {
    const owners = this.resolveSessionCapabilityOwners(sessionId)
    for (const [token, owner] of this.skillImportTokenOwners) {
      if (token === beforeToken) break
      if (!owners.has(owner)) continue
      this.skillImportTokenOwners.delete(token)
      this.revokeSessionCapability(token)
    }
  }

  private revokePlanSessionCapabilities(sessionId: string): void {
    for (const ownedSessionId of this.resolveSessionCapabilityOwners(sessionId)) {
      const tokens = this.planRpcTokens.get(ownedSessionId)
      for (const token of tokens ?? []) this.revokeSessionCapability(token)
      this.planRpcTokens.delete(ownedSessionId)
    }
  }

  // Runtime generations overlap during adoption. Only a caller holding every current ACP
  // credential in this alias closure may remove the shared Session state. Concrete release()
  // callbacks still revoke the caller's own credentials when this ownership check fails.
  releaseSessionCapabilitiesIfOwned(sessionId: string, capabilityTokens: readonly string[]): void {
    const expected = new Set(capabilityTokens)
    let ownsCurrentCapability = false
    const owners = this.resolveSessionCapabilityOwners(sessionId)
    for (const [token, owner] of this.skillImportTokenOwners) {
      if (!owners.has(owner)) continue
      if (!expected.has(token)) return
      ownsCurrentCapability = true
    }
    for (const owner of owners) {
      const notebookToken = this.sessionRpcTokens.get(owner)
      if (notebookToken) {
        if (!expected.has(notebookToken)) return
        ownsCurrentCapability = true
      }
      for (const token of this.planRpcTokens.get(owner) ?? []) {
        if (!expected.has(token)) return
        ownsCurrentCapability = true
      }
    }
    if (ownsCurrentCapability) this.releaseSessionCapabilities(sessionId)
  }

  // Releases ACP-owned session state without revoking the persistent control-plane capability. The
  // Notebook RuntimeSession owns that capability and revokes it through connection.release().
  releaseSessionCapabilities(sessionId: string): void {
    const ownedSessionIds = this.resolveSessionCapabilityOwners(sessionId)

    this.revokeAgentSessionCapabilities(sessionId)
    this.revokeSkillImportSessionCapabilities(sessionId)
    this.revokePlanSessionCapabilities(sessionId)
    for (const ownedSessionId of ownedSessionIds) {
      this.cancelCodeWriteProducers(ownedSessionId)
      this.sessionSpecialists.delete(ownedSessionId)
      this.releaseRuntimeBindingAdmissions(ownedSessionId)
      this.executionAuthorizations.delete(ownedSessionId)
      this.claimedDurableExecutionAuthorizations.delete(ownedSessionId)
      this.consumedExecutionToolCalls.delete(ownedSessionId)
      this.computeSubmissionInvocations.delete(ownedSessionId)
    }
    for (const [aliasSessionId, targetSessionId] of this.sessionAliases) {
      if (ownedSessionIds.has(aliasSessionId) || ownedSessionIds.has(targetSessionId)) {
        this.sessionAliases.delete(aliasSessionId)
      }
    }
    this.onSessionReleased?.(sessionId)
  }

  private releaseRuntimeBindingAdmissions(
    sessionId: string,
    agentFrameId?: string,
    attemptId?: string
  ): void {
    const receipts = this.runtimeBindingAdmissions.get(sessionId)
    if (!receipts) return
    for (const [key, receipt] of receipts) {
      // Main turn cleanup must leave independently running delegated Attempts fenced.
      if (
        receipt.attemptId === attemptId &&
        (!agentFrameId || receipt.agentFrameId === agentFrameId)
      )
        receipts.delete(key)
    }
    if (receipts.size === 0) this.runtimeBindingAdmissions.delete(sessionId)
  }

  // Resolve the same host-owned lane used by authenticated RPC; a child runtime's local ACP
  // Session identity is never sufficient to select its parent Session or Notebook Frame.
  runtimeBindingAdmissionRequest(
    request: import('../../shared/notebook').NotebookSessionRequest & {
      language: import('../../shared/notebook').NotebookLanguage
      runtimeId: string
    },
    connection?: NotebookRpcConnection
  ): (typeof request & { delegatedWorkAttemptId?: string }) | undefined {
    const capability = connection ? this.sessionRpcCapabilities.get(connection.token) : undefined
    if (connection && !capability) return undefined
    const delegated = capability?.delegatedNotebook
    if (delegated) {
      if (delegated.revoked) return undefined
      return {
        ...request,
        sessionId: capability.sessionId,
        projectId: capability.projectId,
        workspaceCwd: delegated.workspaceCwd,
        provenanceContext: delegated.provenanceContext,
        delegatedWorkAttemptId: delegated.attemptId
      }
    }
    const sessionId = this.sessionAliases.get(request.sessionId) ?? request.sessionId
    const turn = this.activeArtifactTurnBindings.get(sessionId)
    return turn
      ? {
          ...request,
          sessionId,
          projectId: turn.projectId,
          provenanceContext: turn.provenanceContext
        }
      : undefined
  }

  // Receipts only require a fresh host decision; they never authorize execution or a binding.
  authorizeRuntimeBindingAdmission(
    admission: {
      sessionId: string
      toolCallId: string
      promptMessageId: string
      language: import('../../shared/notebook').NotebookLanguage
      runtimeId: string
    },
    connection?: NotebookRpcConnection
  ): boolean {
    const request = this.runtimeBindingAdmissionRequest(
      { ...admission, workspaceCwd: '' },
      connection
    )
    const context = request?.provenanceContext
    if (!request || !context || context.promptMessageId !== admission.promptMessageId) return false
    const receipts = this.runtimeBindingAdmissions.get(request.sessionId) ?? new Map()
    const key = JSON.stringify([
      context.agentFrameId,
      request.delegatedWorkAttemptId,
      admission.toolCallId
    ])
    const receipt = {
      promptMessageId: admission.promptMessageId,
      language: admission.language,
      runtimeId: admission.runtimeId,
      agentFrameId: context.agentFrameId,
      attemptId: request.delegatedWorkAttemptId
    }
    const existing = receipts.get(key)
    if (existing && JSON.stringify(existing) !== JSON.stringify(receipt)) return false
    receipts.set(key, receipt)
    this.runtimeBindingAdmissions.set(request.sessionId, receipts)
    return true
  }

  private claimRuntimeBindingAdmission(
    sessionId: string,
    params: Record<string, unknown>,
    capability: NotebookRpcSessionBinding
  ): boolean {
    const receipts = this.runtimeBindingAdmissions.get(sessionId)
    if (!receipts?.size) return false
    const context =
      capability.delegatedNotebook?.provenanceContext ??
      this.activeArtifactTurnBindings.get(sessionId)?.provenanceContext
    const attemptId = capability.delegatedNotebook?.attemptId
    let ownsReceipt = false
    for (const [key, receipt] of receipts) {
      if (
        receipt.agentFrameId !== capability.agentFrameId ||
        receipt.attemptId !== attemptId ||
        receipt.language !== params.language
      )
        continue
      ownsReceipt = true
      if (
        receipt.promptMessageId === context?.promptMessageId &&
        receipt.language === params.language &&
        receipt.runtimeId === params.runtimeId
      ) {
        receipts.delete(key)
        if (receipts.size === 0) this.runtimeBindingAdmissions.delete(sessionId)
        return true
      }
    }
    if (ownsReceipt)
      throw new RpcHttpError(
        409,
        'Notebook Runtime binding does not match its pending host admission.'
      )
    return false
  }

  // Creates the app-owned half of an exact ACP-tool/Notebook-Run join before permission is released.
  // The authenticated RPC bridge consumes it only for the matching method and active prompt. Two
  // different unclaimed calls for the same lane become ambiguous and therefore never show running.
  authorizeExecution(authorization: {
    sessionId: string
    toolCallId: string
    promptMessageId: string
    method: NotebookExecutionRpcMethod
    rawInput?: unknown
  }): string | undefined {
    const sessionId = this.sessionAliases.get(authorization.sessionId) ?? authorization.sessionId
    const inputFingerprint = notebookExecutionInputFingerprint(
      authorization.method,
      authorization.rawInput
    )
    if (
      !inputFingerprint ||
      this.activeArtifactTurnBindings.get(sessionId)?.provenanceContext.promptMessageId !==
        authorization.promptMessageId ||
      this.consumedExecutionToolCalls.get(sessionId)?.has(authorization.toolCallId)
    ) {
      return undefined
    }

    const byMethod = this.executionAuthorizations.get(sessionId) ?? new Map()
    const existing = byMethod.get(authorization.method)
    if (existing === 'ambiguous') return undefined
    if (
      existing?.toolCallId === authorization.toolCallId &&
      existing.inputFingerprint === inputFingerprint
    ) {
      return existing.executionInvocationId
    }
    if (existing) {
      byMethod.set(authorization.method, 'ambiguous')
      this.executionAuthorizations.set(sessionId, byMethod)
      return undefined
    }

    const executionInvocationId = randomUUID()
    byMethod.set(authorization.method, {
      executionInvocationId,
      toolCallId: authorization.toolCallId,
      promptMessageId: authorization.promptMessageId,
      inputFingerprint
    })
    this.executionAuthorizations.set(sessionId, byMethod)
    return executionInvocationId
  }

  private claimExecutionAuthorization(
    sessionId: string,
    method: string,
    params: Record<string, unknown>
  ): string | undefined {
    if (method !== 'execute' && method !== 'executeControl' && method !== 'executeShell') {
      return undefined
    }
    const byMethod = this.executionAuthorizations.get(sessionId)
    const authorization = byMethod?.get(method)
    byMethod?.delete(method)
    if (byMethod?.size === 0) this.executionAuthorizations.delete(sessionId)
    if (!authorization) {
      const claimed = this.claimedDurableExecutionAuthorizations.get(sessionId)?.get(method)
      const activePrompt =
        this.activeArtifactTurnBindings.get(sessionId)?.provenanceContext.promptMessageId
      return claimed &&
        claimed.promptMessageId === activePrompt &&
        notebookExecutionInputFingerprint(method, params) === claimed.inputFingerprint
        ? claimed.executionInvocationId
        : undefined
    }
    if (authorization === 'ambiguous') return undefined
    const consumed = this.consumedExecutionToolCalls.get(sessionId) ?? new Set<string>()
    consumed.add(authorization.toolCallId)
    this.consumedExecutionToolCalls.set(sessionId, consumed)
    if (
      this.activeArtifactTurnBindings.get(sessionId)?.provenanceContext.promptMessageId !==
        authorization.promptMessageId ||
      notebookExecutionInputFingerprint(method, params) !== authorization.inputFingerprint
    ) {
      return undefined
    }
    const claimed =
      this.claimedDurableExecutionAuthorizations.get(sessionId) ??
      new Map<NotebookExecutionRpcMethod, NotebookExecutionAuthorization>()
    claimed.set(method, authorization)
    this.claimedDurableExecutionAuthorizations.set(sessionId, claimed)
    return authorization.executionInvocationId
  }

  private async canonicalizeDelegationInputs(
    requestOrRequests: DurableDelegateRequest | readonly DurableDelegateRequest[],
    caller: AuthenticatedDelegateCaller
  ): Promise<DurableDelegateRequest | readonly DurableDelegateRequest[]> {
    const requests = parseRpcParams(() => assertDelegateRequestShape(requestOrRequests))
    parseRpcParams(() => assertDelegateInputShape(requests))
    const bareIdentityLookups = new Map<string, Promise<string>>()
    const canonicalizeBareIdentity = (identity: string): Promise<string> => {
      const pending = bareIdentityLookups.get(identity)
      if (pending) return pending
      const lookup = (async () => {
        if (!this.delegationInputCatalog) {
          throw new Error(DELEGATION_INPUT_UNAVAILABLE_MESSAGE)
        }
        const candidates = await this.delegationInputCatalog.readHostArtifactCatalog({
          projectId: caller.session.projectId,
          versionId: identity,
          finalizedArtifactsOnly: true
        })
        const item = candidates.length === 1 ? candidates[0] : undefined
        if (
          !item ||
          item.projectId !== caller.session.projectId ||
          item.sessionId !== caller.session.sessionId
        ) {
          throw new RpcHttpError(403, DELEGATION_INPUT_UNAVAILABLE_MESSAGE)
        }
        return item.source === 'upload'
          ? createUploadVersionReference(item.versionId, {
              projectId: item.projectId,
              sessionId: item.sessionId
            })
          : createArtifactVersionLocator({
              projectId: item.projectId,
              appSessionId: item.sessionId,
              artifactId: item.sourceFileId,
              versionId: item.versionId
            })
      })()
      bareIdentityLookups.set(identity, lookup)
      return lookup
    }
    const canonicalized = await Promise.all(
      requests.map(async (request) => {
        if (!Array.isArray(request.inputs) || request.inputs.length === 0) return request
        const inputs = await Promise.all(
          request.inputs.map((identity) =>
            parseUploadVersionReference(identity) || parseArtifactVersionLocator(identity)
              ? identity
              : canonicalizeBareIdentity(identity)
          )
        )
        return { ...request, inputs }
      })
    )
    return Array.isArray(requestOrRequests) ? canonicalized : canonicalized[0]
  }

  createExecutionIntent(scope: NotebookExecutionIntentScope): NotebookExecutionIntent {
    return this.service.createExecutionIntent?.(scope) ?? new NotebookExecutionIntent(scope)
  }

  currentExecutionIntent(scope: NotebookExecutionIntentScope): NotebookExecutionIntent | undefined {
    return this.service.currentExecutionIntent?.(scope)
  }

  rememberExecutionIntent(
    scope: NotebookExecutionOriginScope,
    promptId: string,
    intent: NotebookExecutionIntent
  ): void {
    this.service.rememberExecutionIntent?.(scope, promptId, intent)
  }

  resolveExecutionIntent(
    scope: NotebookExecutionIntentScope,
    promptId: string
  ): NotebookExecutionIntent | undefined {
    return this.service.resolveExecutionIntent?.(scope, promptId)
  }

  private bindManagedTurn(
    owner: NotebookRpcSessionBinding,
    token: string,
    promptMessageId: string
  ): ManagedNotebookTurn {
    // The provider may have adopted a canonical Session id since this connection was issued.
    const currentSessionId = this.sessionAliases.get(owner.sessionId) ?? owner.sessionId
    // Delegates own an independent Attempt. Its parent prompt can differ from
    // the provider prompt checked by the route, and can finish before the child.
    const delegate = owner.delegatedNotebook
    const turn = delegate ?? this.activeArtifactTurnBindings.get(currentSessionId)
    const proofs: NonNullable<NotebookRpcSessionBinding['managedProofs']> = new Map()
    let closed = false
    owner.managedProofs?.clear()
    owner.managedProofs = proofs
    return {
      grant: (approval) => {
        if (
          closed ||
          !turn ||
          delegate?.revoked ||
          (!delegate && turn.provenanceContext.promptMessageId !== promptMessageId) ||
          owner.managedProofs !== proofs ||
          owner !== this.sessionRpcCapabilities.get(token) ||
          turn !== (delegate ?? this.activeArtifactTurnBindings.get(currentSessionId))
        )
          return undefined
        const inputFingerprint = managedExecutionFingerprint(
          approval.method,
          approval.executionInput
        )
        if (!inputFingerprint) return undefined
        const proof = randomUUID()
        proofs.set(proof, {
          turn,
          method: approval.method,
          toolCallId: approval.toolCallId,
          executionInvocationId: approval.executionInvocationId,
          inputFingerprint,
          promptMessageId
        })
        return {
          proof,
          release: () => {
            proofs.delete(proof)
          }
        }
      },
      close: () => {
        closed = true
        proofs.clear()
        if (owner.managedProofs === proofs) delete owner.managedProofs
      }
    }
  }

  async issueSessionConnection(
    sessionId: string,
    projectId: string,
    agentFrameId: string,
    memoryTools = true,
    executionIntent?: NotebookExecutionIntent,
    options: { preserveSessionIntent?: boolean; dispatchScoped?: boolean } = {}
  ): Promise<NotebookRpcConnection> {
    if (!agentFrameId.trim()) {
      throw new Error('Notebook RPC capabilities require an explicit Agent Frame owner.')
    }
    const connection = await this.ensureStarted()
    // A context reset issues the replacement under the final ACP id, while the original token can be
    // keyed by its pre-start notebook-session-* alias. Rotate the complete Agent-facing alias closure;
    // dedicated control-plane capabilities stay valid for the live Notebook runtime.
    this.revokeAgentSessionCapabilities(sessionId)

    const token = randomUUID()
    const resolvedSessionId = this.sessionAliases.get(sessionId) ?? sessionId
    const resolvedAgentFrameId =
      resolvedSessionId !== sessionId && agentFrameId === `root-frame-${sessionId}`
        ? `root-frame-${resolvedSessionId}`
        : agentFrameId
    this.sessionRpcTokens.set(sessionId, token)
    let intent =
      executionIntent ??
      this.service.currentExecutionIntent?.({ projectId, sessionId: resolvedSessionId })
    if (intent) {
      // A result can borrow its originating grant through this credential while the
      // composer and session-wide recovery still follow the latest user turn.
      if (!options.preserveSessionIntent)
        this.service.bindExecutionIntent?.({ projectId, sessionId: resolvedSessionId }, intent)
    } else {
      // Resume and capability discovery grant reads, never another user execution context.
      // Keep this refusal local to the credential so the first trusted user prompt can mint.
      intent = new NotebookExecutionIntent({ projectId, sessionId: resolvedSessionId })
      intent.block('originating-execution-context-unavailable', { phase: 'session-bootstrap' })
    }
    let binding: NotebookRpcSessionBinding = {
      sessionId: resolvedSessionId,
      projectId,
      agentFrameId: resolvedAgentFrameId,
      memoryTools,
      executionIntent: intent,
      ...(options.dispatchScoped
        ? {
            dispatchScoped: true,
            dispatchArtifactTurn: this.activeArtifactTurnBindings.get(resolvedSessionId)
          }
        : {}),
      delegatedWorkRole: 'main'
    }
    this.sessionRpcCapabilities.set(token, binding)
    return withNotebookExecutionIntent(
      {
        endpoint: connection.endpoint,
        socketPath: connection.socketPath,
        token,
        bindManagedTurn: (promptMessageId) => this.bindManagedTurn(binding, token, promptMessageId),
        prepareInitialExecution: (executionIntent, preserveSessionIntent) => {
          if (this.sessionRpcCapabilities.get(token) !== binding)
            throw new Error('Notebook execution capability was superseded.')
          const currentSessionId = this.sessionAliases.get(binding.sessionId) ?? binding.sessionId
          if (
            executionIntent.scope.projectId !== binding.projectId ||
            executionIntent.scope.sessionId !== currentSessionId
          )
            throw new Error('Notebook execution intent does not belong to this Session.')
          // Replace the binding rather than mutating its intent: requests admitted before this
          // preparation must never acquire the new user's authority after awaiting their body.
          const prepared = {
            ...binding,
            executionIntent,
            executionReady: false,
            dispatchArtifactTurn: this.activeArtifactTurnBindings.get(currentSessionId)
          }
          binding = prepared
          this.sessionRpcCapabilities.set(token, prepared)
          let finalized = false
          return {
            commit: (intent = executionIntent) => {
              if (finalized || this.sessionRpcCapabilities.get(token) !== prepared)
                throw new Error('Notebook execution preparation was superseded.')
              if (!preserveSessionIntent)
                this.service.bindExecutionIntent?.(
                  { projectId: executionIntent.scope.projectId, sessionId: currentSessionId },
                  intent
                )
              prepared.executionIntent = intent
              prepared.executionReady = true
              finalized = true
            },
            release: () => {
              if (finalized) return
              finalized = true
              executionIntent.abandonUserExecution()
              // Keep the installed connection dormant so a cancelled first send can be retried.
              // A stale release cannot modify a successor's binding.
              if (this.sessionRpcCapabilities.get(token) === prepared)
                prepared.executionReady = false
            }
          }
        },
        deferExecution: () => {
          const deferred = binding
          deferred.executionReady = false
          return (intent) => {
            if (this.sessionRpcCapabilities.get(token) !== deferred)
              throw new Error('Notebook execution capability was superseded.')
            if (intent) deferred.executionIntent = intent
            deferred.executionReady = true
          }
        },
        release: () => {
          // A stale startup may release after a same-ID successor has rotated the current token. Revoke
          // only this concrete capability and clear the owner projection only while it still points here.
          if (this.sessionRpcTokens.get(sessionId) === token) {
            this.sessionRpcTokens.delete(sessionId)
          }
          this.revokeSessionCapability(token)
        }
      },
      intent
    )
  }

  // Provisions one fail-closed child capability. The caller supplies the durable Attempt check;
  // revocation closes admission before tearing down only this Frame's lane and draining its request.
  async issueDelegatedNotebookConnection(
    scope: DelegatedNotebookConnectionRequest
  ): Promise<DelegatedNotebookConnection> {
    const required = [
      scope.projectId,
      scope.sessionId,
      scope.rootFrameId,
      scope.agentFrameId,
      scope.attemptId,
      scope.messageBranchId,
      scope.runtimeSegmentId,
      scope.promptMessageId,
      scope.workspaceCwd
    ]
    if (required.some((value) => !value.trim()) || scope.agentFrameId === scope.rootFrameId) {
      throw new Error('Delegated Notebook capability scope is incomplete or not a child Frame.')
    }
    const connection = await this.ensureStarted()
    const token = randomUUID()
    const delegatedNotebook: NonNullable<NotebookRpcSessionBinding['delegatedNotebook']> = {
      viewImageBackend: scope.viewImageBackend
        ? Object.freeze({ ...scope.viewImageBackend, generationToken: {} })
        : undefined,
      permissionPrompts: scope.permissionPrompts,
      attemptId: scope.attemptId,
      workspaceCwd: scope.workspaceCwd,
      provenanceContext: {
        rootFrameId: scope.rootFrameId,
        agentFrameId: scope.agentFrameId,
        messageBranchId: scope.messageBranchId,
        runtimeSegmentId: scope.runtimeSegmentId,
        promptMessageId: scope.promptMessageId
      },
      isAttemptWritable: scope.isAttemptWritable,
      revoked: false,
      inFlightRequests: 0,
      drainWaiters: new Set()
    }
    let intent =
      scope.executionIntent ?? this.service.resolveExecutionIntent?.(scope, scope.promptMessageId)
    if (!intent && this.service.createExecutionIntent) {
      intent = new NotebookExecutionIntent({
        projectId: scope.projectId,
        sessionId: scope.sessionId
      })
      intent.block('originating-execution-context-unavailable', {
        phase: 'delegated-connection',
        originMessageId: scope.promptMessageId
      })
    }
    if (intent) this.service.rememberExecutionIntent?.(scope, scope.promptMessageId, intent)
    const binding: NotebookRpcSessionBinding = {
      sessionId: scope.sessionId,
      projectId: scope.projectId,
      agentFrameId: scope.agentFrameId,
      allowedMethods: new Set([
        ...NOTEBOOK_LOCAL_RPC_METHODS,
        'capabilitiesCall',
        'hostSdkHelp',
        'delegatedWorkCall',
        'delegatedOutputCall',
        'requestUserInput'
      ]),
      delegatedWorkRole: 'delegate',
      delegatedWorkAttemptId: scope.attemptId,
      capabilityLifetime: new AbortController(),
      executionIntent: intent,
      delegatedNotebook
    }
    this.sessionRpcCapabilities.set(token, binding)
    const ownedTokens = new Set([token])
    let revokePromise: Promise<void> | undefined
    const revoke = (): Promise<void> => {
      if (revokePromise) return revokePromise
      delegatedNotebook.revoked = true
      binding.capabilityLifetime?.abort()
      for (const ownedToken of ownedTokens) this.revokeSessionCapability(ownedToken)
      ownedTokens.clear()
      const drained =
        delegatedNotebook.inFlightRequests === 0
          ? Promise.resolve()
          : new Promise<void>((resolve) => delegatedNotebook.drainWaiters.add(resolve))
      const shutdown = this.service.shutdown({
        projectId: scope.projectId,
        sessionId: scope.sessionId,
        workspaceCwd: scope.workspaceCwd,
        provenanceContext: delegatedNotebook.provenanceContext,
        delegatedWorkAttemptId: scope.attemptId
      } as Parameters<NotebookLocalRpcCapability['shutdown']>[0] & {
        delegatedWorkAttemptId: string
      })
      revokePromise = Promise.all([drained, shutdown]).then(
        () => undefined,
        (error) => {
          // Admission stays revoked; only the failed lane teardown is retryable. Keeping a
          // rejected promise here would prevent delegated cleanup recovery from reaping it.
          revokePromise = undefined
          throw error
        }
      )
      return revokePromise
    }
    const result = {
      endpoint: connection.endpoint,
      socketPath: connection.socketPath,
      token,
      bindManagedTurn: (promptMessageId: string) =>
        this.bindManagedTurn(binding, token, promptMessageId),
      prepareInitialExecution: (nextIntent: NotebookExecutionIntent) => {
        const assertCurrent = (): void => {
          if (delegatedNotebook.revoked || this.sessionRpcCapabilities.get(token) !== binding)
            throw new Error('Delegated Notebook execution authority expired.')
          // The Attempt already owns this inherited grant. First dispatch cannot mint or replace
          // the root user's authority; later delivered turns rotate their concrete credentials.
          if (nextIntent !== binding.executionIntent)
            throw new Error('Delegated Notebook execution intent does not belong to this Attempt.')
        }
        assertCurrent()
        let finalized = false
        return {
          commit: () => {
            if (finalized) throw new Error('Delegated Notebook preparation is already finalized.')
            assertCurrent()
            finalized = true
          },
          release: () => {
            finalized = true
          }
        }
      },
      refreshExecutionIntent: async (
        nextIntent: NotebookExecutionIntent
      ): Promise<NotebookRpcConnection> => {
        if (delegatedNotebook.revoked || !(await delegatedNotebook.isAttemptWritable()))
          throw new RpcHttpError(403, 'Delegated Notebook execution authority expired.')
        if (delegatedNotebook.revoked)
          throw new RpcHttpError(403, 'Delegated Notebook execution authority expired.')
        const nextToken = randomUUID()
        // Credential retirement closes only future admission. The original Attempt still owns
        // previously dispatched background work and revokes that shared lifetime at teardown.
        for (const ownedToken of ownedTokens) this.revokeSessionCapability(ownedToken, true)
        ownedTokens.clear()
        ownedTokens.add(nextToken)
        const refreshed = { ...binding, managedProofs: undefined, executionIntent: nextIntent }
        this.sessionRpcCapabilities.set(nextToken, refreshed)
        this.service.rememberExecutionIntent?.(
          { projectId: scope.projectId, sessionId: scope.sessionId },
          `notebook-capability:${nextToken}`,
          nextIntent
        )
        return withNotebookExecutionIntent(
          {
            endpoint: connection.endpoint,
            socketPath: connection.socketPath,
            token: nextToken,
            bindManagedTurn: (promptMessageId: string) =>
              this.bindManagedTurn(refreshed, nextToken, promptMessageId),
            release: () => {
              ownedTokens.delete(nextToken)
              this.revokeSessionCapability(nextToken)
            }
          },
          nextIntent
        )
      },
      release: () => {
        // Session credential replacement must not revoke the Attempt's refreshed credentials.
        ownedTokens.delete(token)
        this.revokeSessionCapability(token, true)
      },
      revoke
    }
    return intent ? withNotebookExecutionIntent(result, intent) : result
  }

  async issueSkillImportConnection(
    sessionId: string,
    options: Readonly<{ replaceExisting?: boolean }> = {}
  ): Promise<NotebookRpcConnection & { commit: () => void }> {
    const connection = await this.ensureStarted()
    const token = randomUUID()
    this.skillImportTokenOwners.set(token, sessionId)
    this.sessionRpcCapabilities.set(token, {
      sessionId,
      allowedMethods: SKILL_IMPORT_RPC_METHODS
    })
    const commit = (): void => {
      if (this.skillImportTokenOwners.has(token))
        this.revokeSkillImportSessionCapabilities(sessionId, token)
    }
    if (options.replaceExisting !== false) commit()
    return {
      endpoint: connection.endpoint,
      socketPath: connection.socketPath,
      token,
      commit,
      release: () => {
        this.skillImportTokenOwners.delete(token)
        this.revokeSessionCapability(token)
      }
    }
  }

  async issuePlanConnection(
    sessionId: string,
    projectId: string,
    options: Readonly<{ replaceExisting?: boolean }> = {}
  ): Promise<NotebookRpcConnection> {
    const connection = await this.ensureStarted()
    if (options.replaceExisting !== false) this.revokePlanSessionCapabilities(sessionId)

    const token = randomUUID()
    const tokens = this.planRpcTokens.get(sessionId) ?? new Set<string>()
    tokens.add(token)
    this.planRpcTokens.set(sessionId, tokens)
    this.sessionRpcCapabilities.set(token, {
      sessionId,
      projectId,
      allowedMethods: PLAN_RPC_METHODS,
      capabilityLifetime: new AbortController()
    })
    return {
      endpoint: connection.endpoint,
      socketPath: connection.socketPath,
      token,
      release: () => {
        const activeTokens = this.planRpcTokens.get(sessionId)
        activeTokens?.delete(token)
        if (activeTokens?.size === 0) this.planRpcTokens.delete(sessionId)
        this.revokeSessionCapability(token)
      }
    }
  }

  private findDelegatedViewImageBinding(
    caller: HostViewImageCaller
  ): NotebookRpcSessionBinding | undefined {
    if (
      caller.role !== 'delegate' ||
      !caller.projectId ||
      !caller.agentFrameId ||
      !caller.attemptId
    )
      return undefined
    for (const binding of this.sessionRpcCapabilities.values()) {
      const delegated = binding.delegatedNotebook
      if (
        !delegated ||
        delegated.revoked ||
        binding.projectId !== caller.projectId ||
        binding.sessionId !== caller.sessionId ||
        binding.agentFrameId !== caller.agentFrameId ||
        delegated.attemptId !== caller.attemptId
      )
        continue
      return binding
    }
    return undefined
  }

  // The image service requests durable Attempt authority only at admission and publication.
  // Its repeated current-identity checks use the in-memory projection instead.
  // Revocation and capability replacement take effect immediately without rereading the Session.
  async captureDelegatedViewImageBackend(
    caller: HostViewImageCaller,
    options?: HostViewImageBackendCaptureOptions
  ): Promise<HostViewImageBackend | undefined> {
    const binding = this.findDelegatedViewImageBinding(caller)
    const delegated = binding?.delegatedNotebook
    if (!delegated) return undefined
    if (
      options?.requireWritableAttempt &&
      (!(await delegated.isAttemptWritable()) ||
        this.findDelegatedViewImageBinding(caller) !== binding)
    )
      return undefined
    return delegated.viewImageBackend
  }

  // Issues a dedicated capability for the persistent control-plane REPL. Unlike the Agent-facing
  // session connection, this does not rotate `sessionRpcTokens`: both callers remain valid, and the
  // narrower capability cannot invoke Notebook lifecycle or execution RPC methods.
  async issueControlConnection(
    sessionId: string,
    projectId: string,
    agentFrameId: string,
    delegatedWorkIdentity: Readonly<{
      role: 'main' | 'delegate'
      attemptId?: string
    }> = { role: 'main' },
    executionCwd?: string
  ): Promise<
    NotebookRpcConnection & {
      beginControlInvocation(
        context: TrustedControlInvocationIdentity,
        intent?: NotebookExecutionIntent,
        credential?: string,
        recordInputRead?: (input: NotebookRunInputFile) => void
      ): (() => readonly string[]) & { readonly nonce: string }
      completeControlInvocation(
        controlInvocationId: string,
        signal?: AbortSignal
      ): Promise<readonly TransientViewImage[]>
      discardControlInvocation(controlInvocationId: string): void
      revoke: () => void
      release: () => void
    }
  > {
    if (!agentFrameId.trim()) {
      throw new Error('Notebook control capabilities require an explicit Agent Frame owner.')
    }
    const connection = await this.ensureStarted()
    const token = randomUUID()
    const resolvedSessionId = this.sessionAliases.get(sessionId) ?? sessionId
    const resolvedAgentFrameId =
      resolvedSessionId !== sessionId && agentFrameId === `root-frame-${sessionId}`
        ? `root-frame-${resolvedSessionId}`
        : agentFrameId
    const binding: NotebookRpcSessionBinding = {
      sessionId: resolvedSessionId,
      projectId,
      agentFrameId: resolvedAgentFrameId,
      memoryTools: delegatedWorkIdentity.role === 'main',
      delegatedWorkRole: delegatedWorkIdentity.role,
      ...(delegatedWorkIdentity.attemptId
        ? { delegatedWorkAttemptId: delegatedWorkIdentity.attemptId }
        : {}),
      allowedMethods:
        delegatedWorkIdentity.role === 'delegate'
          ? DELEGATED_CONTROL_RPC_METHODS
          : CONTROL_RPC_METHODS,
      isControl: true,
      ...(executionCwd ? { executionCwd } : {})
    }
    this.sessionRpcCapabilities.set(token, binding)
    const ownedControlInvocationIds = new Set<string>()

    return {
      endpoint: connection.endpoint,
      socketPath: connection.socketPath,
      token,
      beginControlInvocation: (context, intent, credential, recordInputRead) => {
        const nonce = randomUUID()
        const identity = Object.freeze({ ...context })
        binding.controlInvocations ??= new Map()
        const authority = {
          identity,
          intent,
          credential,
          recordInputRead,
          active: true,
          connectorAttempts: new Set<string>(),
          pdfReadAbortController: new AbortController()
        }
        binding.controlInvocations.set(nonce, authority)
        // Retain a bounded window for late callbacks from a persistent REPL. Expiring an entry
        // closes future admission; requests that already captured it keep their own authority.
        if (binding.controlInvocations.size > MAX_CONTROL_INVOCATION_HISTORY) {
          const oldest = binding.controlInvocations.keys().next().value
          if (oldest) binding.controlInvocations.delete(oldest)
        }
        binding.activeControlInvocation = context
        ownedControlInvocationIds.add(context.toolInvocationId)
        return Object.assign(
          () => {
            authority.active = false
            authority.recordInputRead = undefined
            authority.pdfReadAbortController.abort()
            if (binding.activeControlInvocation === context) {
              delete binding.activeControlInvocation
            }
            const connectorAttempts = [...authority.connectorAttempts]
            authority.connectorAttempts.clear()
            return connectorAttempts
          },
          { nonce }
        )
      },
      completeControlInvocation: async (controlInvocationId, signal) => {
        if (!ownedControlInvocationIds.has(controlInvocationId)) return []
        for (const authority of binding.controlInvocations?.values() ?? [])
          if (authority.identity.toolInvocationId === controlInvocationId) {
            authority.pdfReadAbortController.abort()
          }
        const images = this.hostViewImage
          ? await this.hostViewImage.complete(controlInvocationId, signal)
          : []
        ownedControlInvocationIds.delete(controlInvocationId)
        return images
      },
      discardControlInvocation: (controlInvocationId) => {
        if (!ownedControlInvocationIds.has(controlInvocationId)) return
        for (const authority of binding.controlInvocations?.values() ?? [])
          if (authority.identity.toolInvocationId === controlInvocationId) {
            authority.pdfReadAbortController.abort()
          }
        this.hostViewImage?.discard(controlInvocationId)
        ownedControlInvocationIds.delete(controlInvocationId)
      },
      // Epoch retirement closes RPC admission immediately; already produced images remain owned
      // by their invocation until its completion gate accepts or discards them.
      revoke: () => {
        for (const authority of binding.controlInvocations?.values() ?? []) {
          authority.pdfReadAbortController.abort()
        }
        this.revokeSessionCapability(token)
      },
      release: () => {
        for (const authority of binding.controlInvocations?.values() ?? []) {
          authority.pdfReadAbortController.abort()
        }
        for (const controlInvocationId of ownedControlInvocationIds) {
          this.hostViewImage?.discard(controlInvocationId)
        }
        ownedControlInvocationIds.clear()
        this.revokeSessionCapability(token)
      }
    }
  }

  registerSessionSpecialist(sessionId: string, specialistId: string | undefined): void {
    if (specialistId) this.sessionSpecialists.set(sessionId, specialistId)
    else this.sessionSpecialists.delete(sessionId)
  }

  // Pins Notebook executions to one app-owned active Artifact turn. Project authority is installed
  // with provenance at turn activation, independently of whether the prompt carried attachments.
  setArtifactTurnBinding(sessionId: string, binding: ActiveArtifactTurnBinding): void {
    const previous = this.activeArtifactTurnBindings.get(sessionId)
    if (
      previous &&
      (previous.ownerExecutionId !== binding.ownerExecutionId ||
        previous.provenanceContext.promptMessageId !== binding.provenanceContext.promptMessageId)
    ) {
      this.cancelCodeWriteProducers(sessionId)
      this.releaseRuntimeBindingAdmissions(sessionId, previous.provenanceContext.agentFrameId)
      this.executionAuthorizations.delete(sessionId)
      this.claimedDurableExecutionAuthorizations.delete(sessionId)
      this.consumedExecutionToolCalls.delete(sessionId)
    }
    const boundTurn: BoundArtifactTurn = {
      ...binding,
      packageState: binding.packageState ?? {},
      pendingRequests: new Map()
    }
    let ownedTurns = this.artifactTurnBindingsByExecution.get(sessionId)
    if (!ownedTurns) {
      ownedTurns = new Map()
      this.artifactTurnBindingsByExecution.set(sessionId, ownedTurns)
    }
    ownedTurns.set(binding.ownerExecutionId, boundTurn)
    this.activeArtifactTurnBindings.set(sessionId, boundTurn)
    const context = binding.provenanceContext
    if (context.agentFrameId === context.rootFrameId) {
      for (const capability of this.sessionRpcCapabilities.values()) {
        if (
          (!capability.allowedMethods || capability.allowedMethods === CONTROL_RPC_METHODS) &&
          !capability.delegatedNotebook &&
          capability.delegatedWorkRole !== 'delegate' &&
          (this.sessionAliases.get(capability.sessionId) ?? capability.sessionId) === sessionId &&
          capability.agentFrameId === `root-frame-${capability.sessionId}`
        ) {
          capability.sessionId = sessionId
          capability.agentFrameId = context.agentFrameId
        }
      }
    }
  }

  blocksPackageRecovery(sessionId: string, tool: string, args: Record<string, unknown>): boolean {
    const turn = this.activeArtifactTurnBindings.get(
      this.sessionAliases.get(sessionId) ?? sessionId
    )
    const methods: Record<string, string> = {
      notebook_restart: 'restart',
      notebook_shutdown: 'shutdown',
      manage_packages: 'managePackages',
      notebook_switch_runtime: 'switchRuntime',
      notebook_bind_runtime: 'bindRuntime'
    }
    return (
      blockedByPackageRefusal(turn?.packageState, methods[tool], args) ||
      (tool === 'manage_packages' &&
        turn?.packageState.successfulInstalls?.has(installRequestKey(args)) === true)
    )
  }

  /** Read-only identity for an embedded harness borrowing this turn's execution capability. */
  getArtifactTurnScope(sessionId: string):
    | {
        sessionId: string
        projectId: string
        ownerExecutionId: string
        promptMessageId: string
      }
    | undefined {
    const canonical = this.sessionAliases.get(sessionId) ?? sessionId
    const binding = this.activeArtifactTurnBindings.get(canonical)
    return binding
      ? {
          sessionId: canonical,
          projectId: binding.projectId,
          ownerExecutionId: binding.ownerExecutionId,
          promptMessageId: binding.provenanceContext.promptMessageId
        }
      : undefined
  }

  isShellDraining(sessionId: string, ownerExecutionId: string): boolean {
    const binding = this.artifactTurnBindingsByExecution.get(sessionId)?.get(ownerExecutionId)
    return Boolean(
      binding &&
      (binding.stopFailure?.stop || [...binding.pendingRequests.values()].includes('executeShell'))
    )
  }

  async clearArtifactTurnBinding(sessionId: string, ownerExecutionId: string): Promise<void> {
    const ownedTurns = this.artifactTurnBindingsByExecution.get(sessionId)
    const binding = ownedTurns?.get(ownerExecutionId)
    if (!binding) return
    // Request ownership outlives the HTTP server reference, including during server shutdown.
    const draining = [...binding.pendingRequests.keys()]
    // Replacement already cancelled the old producers. Never revoke the new turn's authority
    // while draining an older owner.
    if (this.activeArtifactTurnBindings.get(sessionId) === binding) {
      this.cancelCodeWriteProducers(sessionId)
      this.activeArtifactTurnBindings.delete(sessionId)
      this.releaseRuntimeBindingAdmissions(sessionId, binding.provenanceContext.agentFrameId)
      this.executionAuthorizations.delete(sessionId)
      this.claimedDurableExecutionAuthorizations.delete(sessionId)
      this.consumedExecutionToolCalls.delete(sessionId)
    }
    await Promise.all(draining)
    if (ownedTurns?.get(ownerExecutionId) === binding) {
      ownedTurns.delete(ownerExecutionId)
      if (ownedTurns.size === 0) this.artifactTurnBindingsByExecution.delete(sessionId)
    }
    if (binding.stopFailure) throw binding.stopFailure
    const unresolvedKernel = [...(binding.kernelStopFailures?.values() ?? [])].find(
      (failure) => !isNotebookKernelStopResolved(failure)
    )
    if (unresolvedKernel) throw unresolvedKernel
  }

  async prepareNotebookTurnInputs(
    request: RegisterNotebookTurnInputsRequest
  ): Promise<PreparedNotebookTurnInputs> {
    if (!this.inputRegistry) return { inputs: [], commit: () => {}, discard: async () => {} }
    if (!this.inputRegistry.prepareTurn) {
      throw new Error('Notebook input preparation is unavailable.')
    }
    return this.inputRegistry.prepareTurn(request)
  }

  async registerNotebookTurnInputs(
    request: RegisterNotebookTurnInputsRequest
  ): ReturnType<NotebookInputRegistry['registerTurn']> {
    if (!this.inputRegistry) return []
    return this.inputRegistry.registerTurn(request)
  }

  private assertArtifactCapabilityActive(token: string, capability: ArtifactRpcCapability): void {
    if (capability.revoked) {
      throw new RpcHttpError(401, 'Artifact RPC capability is no longer active.')
    }
    if (capability.isOwnerActive ? capability.isOwnerActive() : capability.expiresAt > this.now()) {
      return
    }
    // Preserve the shared drain promise so teardown still waits for previously admitted requests.
    void this.revokeArtifactRunCapability(token)
    throw new RpcHttpError(
      401,
      capability.isOwnerActive
        ? 'Artifact RPC capability is no longer active.'
        : 'Artifact RPC capability expired.'
    )
  }

  private acquireArtifactRpcRequest(
    method: ArtifactRpcMethod,
    token: string,
    params: Record<string, unknown>
  ): { params: Record<string, unknown>; release: () => void } {
    const capability = this.artifactRpcCapabilities.get(token)
    if (!capability) throw new RpcHttpError(401, 'Invalid Artifact RPC capability.')
    this.assertArtifactCapabilityActive(token, capability)
    if (!capability.allowedMethods.has(method)) {
      throw new RpcHttpError(403, `Artifact RPC capability does not allow ${method}.`)
    }

    if (method !== 'artifactSaveVersion' && method !== 'imageGenerate') {
      throw new RpcHttpError(
        409,
        'ARTIFACT_PUBLICATION_UNAVAILABLE: Artifact save protocol changed. Do not retry this turn; tell the user to start a new conversation turn.'
      )
    }
    if (method === 'artifactSaveVersion' && !capability.sourceScope)
      throw new RpcHttpError(403, 'Artifact save requires a trusted source scope.')
    const boundFields = [
      'projectId',
      'appSessionId',
      'artifactStorageSessionId',
      'artifactRunId',
      'rootFrameId',
      'agentFrameId',
      'messageBranchId',
      'runtimeSegmentId',
      'promptMessageId'
    ] as const
    for (const field of boundFields) {
      const expected = capability[field as keyof ArtifactRpcCapabilityBinding]
      // Artifact saves are emitted by the existing host protocol and must carry
      // every binding field. Image requests are also exposed to MCP callers,
      // so the runtime identity is injected from the bearer capability; reject
      // an explicitly supplied conflicting value without requiring callers to
      // know the internal turn envelope.
      if (method === 'artifactSaveVersion' && params[field] !== expected) {
        throw new RpcHttpError(403, `Artifact RPC capability does not match ${field}.`)
      }
      if (method === 'imageGenerate' && params[field] !== undefined && params[field] !== expected) {
        throw new RpcHttpError(403, `Artifact RPC capability does not match ${field}.`)
      }
    }

    const trustedParams = {
      ...params,
      sourceScope: capability.sourceScope,
      projectId: capability.projectId,
      appSessionId: capability.appSessionId,
      artifactStorageSessionId: capability.artifactStorageSessionId,
      artifactRunId: capability.artifactRunId,
      rootFrameId: capability.rootFrameId,
      agentFrameId: capability.agentFrameId,
      messageBranchId: capability.messageBranchId,
      messageBranchAncestry: capability.messageBranchAncestry
        ? [...capability.messageBranchAncestry]
        : undefined,
      messageAncestry: capability.messageAncestry ? [...capability.messageAncestry] : undefined,
      runtimeSegmentId: capability.runtimeSegmentId,
      promptMessageId: capability.promptMessageId,
      agentName: capability.agentName,
      notebookSessionId: capability.notebookSessionId
    }
    capability.inFlightRequests += 1
    let released = false
    return {
      params: trustedParams,
      release: () => {
        if (released) return
        released = true
        capability.inFlightRequests -= 1
        if (capability.inFlightRequests === 0) {
          for (const resolve of capability.drainWaiters) resolve()
          capability.drainWaiters.clear()
        }
      }
    }
  }

  private async readImageInput(
    source: z.infer<typeof imageGenerateRequestSchema>['source'],
    capability: ArtifactRpcCapability,
    metadataOnly = false
  ): Promise<{ bytes: Buffer; input: NotebookRunInputFile; pixels?: number }> {
    const { projectId } = capability
    if (!source) throw new RpcHttpError(400, 'Image editing requires a source Version.')
    if (source.projectId !== projectId) {
      throw new ImageModelError(
        'SOURCE_UNAVAILABLE',
        'Image source Version belongs to another Project. Use the source object returned by image generation or resolve the exact image Version in the current Project.',
        403
      )
    }
    if (!this.inputRegistry?.openTurnContent)
      throw new Error('Image input resolution is unavailable.')
    const opened = await this.inputRegistry.openTurnContent({
      ...source,
      scope: {
        appSessionId: capability.appSessionId,
        artifactRunId: capability.artifactRunId,
        rootFrameId: capability.rootFrameId,
        agentFrameId: capability.agentFrameId,
        messageBranchId: capability.messageBranchId,
        runtimeSegmentId: capability.runtimeSegmentId,
        promptMessageId: capability.promptMessageId,
        assertActive: () => this.assertImageGenerationActive(capability)
      }
    })
    if (!opened)
      throw new ImageModelError(
        'SOURCE_UNAVAILABLE',
        'Image source Version is not available in this turn. Ask the user to mention the exact image Version in this conversation, or use the right-side image editor.',
        403
      )
    const { input, lease } = opened
    try {
      if (lease.size > 64 * 1024 * 1024) {
        throw new RpcHttpError(413, 'Image source exceeds the 64 MiB limit.')
      }
      const bytes = Buffer.from(
        await lease.readRange(0, metadataOnly ? Math.min(lease.size, 1024 * 1024) : lease.size)
      )
      const mime = input.contentType
      const dimensions =
        metadataOnly && mime && isPixelLimitedRasterMimeType(mime)
          ? readRasterImageDimensions(bytes, mime)
          : undefined
      await lease.verifyUnchanged()
      return {
        bytes: metadataOnly ? Buffer.alloc(0) : bytes,
        input,
        pixels: dimensions ? dimensions.width * dimensions.height : undefined
      }
    } finally {
      await lease.close()
    }
  }

  private async imageGenerate(
    params: Record<string, unknown>,
    capability: ArtifactRpcCapability,
    signal: AbortSignal
  ): Promise<unknown> {
    if (!capability.executeImage || !this.writeImageArtifact) {
      throw new Error('Image generation is unavailable.')
    }
    const request = parseRpcParams(() => imageGenerateRequestSchema.parse(params))
    if ((request.operation === 'edit') !== Boolean(request.source)) {
      throw new RpcHttpError(400, 'Image editing requires exactly one source Version.')
    }
    this.assertImageGenerationActive(capability)
    const invocationId = `${capability.artifactRunId}:${request.idempotencyKey}`
    const fingerprint = createHash('sha256')
      .update(
        JSON.stringify([
          // Legacy service receipts omitted the requested filename and full source reference.
          'image-rpc',
          request.operation,
          request.prompt,
          request.options ?? null,
          request.source ?? null,
          request.filename ?? null
        ])
      )
      .digest('hex')
    const key = `${capability.artifactRunId}\0${request.idempotencyKey}`
    const existing = this.imageGenerationInvocations.get(key)
    if (existing) {
      if (existing.fingerprint !== fingerprint) {
        throw new RpcHttpError(409, 'Image idempotency key was reused with different arguments.')
      }
      if (!existing.recheck || !this.readImageArtifact) return existing.result
      try {
        const recovered = await this.readImageArtifact(capability, invocationId)
        this.assertImageGenerationActive(capability)
        const args = recovered?.evidence.connector_execution?.normalized_arguments
        if (
          recovered &&
          args &&
          typeof args.width === 'number' &&
          typeof args.height === 'number' &&
          typeof args.model === 'string' &&
          typeof args.presetId === 'string'
        ) {
          const descriptor = recovered.descriptor
          this.generatedImagePreviews.set(descriptor.versionId, {
            artifactId: descriptor.artifactId,
            capability
          })
          const result = {
            source: {
              sourceKind: 'artifact-version',
              sourceFileId: descriptor.artifactId,
              inputFileVersionId: descriptor.versionId
            },
            artifactId: descriptor.artifactId,
            versionId: descriptor.versionId,
            versionNumber: descriptor.versionNumber,
            filename: descriptor.name,
            mimeType: descriptor.mimeType,
            sizeBytes: descriptor.size,
            width: args.width,
            height: args.height,
            model: args.model,
            presetId: args.presetId,
            parameters: args.parameters ?? {},
            ...(args.usage ? { usage: args.usage } : {}),
            ...(typeof args.generatedImages === 'number'
              ? { generatedImages: args.generatedImages }
              : {})
          }
          existing.recheck = false
          existing.result = Promise.resolve(result)
          return result
        }
      } catch (error) {
        if (error instanceof RpcHttpError) throw error
        // A failed local lookup preserves the original outcome. The provider is never called again.
      }
      return existing.result
    }
    const result = (async (): Promise<unknown> => {
      const sourceMetadata = request.source
        ? await this.readImageInput(request.source, capability, true)
        : undefined
      let sourceEvidence = sourceMetadata?.input
      const publishResult = async (
        generated: ImageModelResult
      ): Promise<{ artifactId: string; versionId: string } & Record<string, unknown>> => {
        const artifact = await this.writeImageArtifact!(
          capability,
          imageArtifactContent(generated, {
            filename: request.filename ?? sourceEvidence?.filename ?? 'generated-image',
            operation: request.operation,
            invocationId,
            prompt: request.prompt,
            inputFiles: sourceEvidence ? [sourceEvidence] : undefined
          })
        )
        if (!artifact.versionId) throw new Error('Image result was not published.')
        if (artifact.versionId && !capability.revoked)
          this.generatedImagePreviews.set(artifact.versionId, {
            artifactId: artifact.artifactId ?? artifact.id,
            capability
          })
        return {
          source: {
            sourceKind: 'artifact-version',
            sourceFileId: artifact.artifactId ?? artifact.id,
            inputFileVersionId: artifact.versionId
          },
          artifactId: artifact.artifactId ?? artifact.id,
          versionId: artifact.versionId,
          versionNumber: artifact.versionNumber,
          filename: artifact.name,
          mimeType: generated.mime,
          width: generated.width,
          height: generated.height,
          sizeBytes: generated.bytes.length,
          model: generated.model,
          presetId: generated.presetId,
          parameters: generated.parameters,
          ...(generated.usage ? { usage: generated.usage } : {}),
          ...(generated.generatedImages !== undefined
            ? { generatedImages: generated.generatedImages }
            : {})
        }
      }
      let published: Awaited<ReturnType<typeof publishResult>> | undefined
      await capability.executeImage!({
        requestFingerprint: fingerprint,
        onResult: async (result) => {
          published = await publishResult(result)
          return { artifactId: published.artifactId, versionId: published.versionId }
        },
        operation: request.operation,
        prompt: request.prompt,
        options: request.options,
        ...(request.source
          ? {
              sourceIdentity: request.source.inputFileVersionId,
              sourceSizeBytes: sourceEvidence?.sizeBytes,
              sourcePixels: sourceMetadata?.pixels,
              source: async () => {
                const { input, bytes } = await this.readImageInput(request.source, capability)
                sourceEvidence = input
                return bytes
              }
            }
          : {}),
        signal,
        context: {
          projectId: capability.projectId,
          sessionId: capability.appSessionId,
          invocationId,
          frameworkId: capability.agentName ?? 'open-science'
        }
      })

      if (!published) throw new Error('Image result was not published.')
      return published
    })()
    const invocation = { fingerprint, result, recheck: false }
    this.imageGenerationInvocations.set(key, invocation)
    try {
      return await result
    } catch (error) {
      if (error instanceof ImageRequestConflictError) {
        if (this.imageGenerationInvocations.get(key) === invocation)
          this.imageGenerationInvocations.delete(key)
      } else if (error instanceof ImageModelError && error.code === 'OUTCOME_UNKNOWN') {
        invocation.recheck = true
      }
      throw error
    }
  }

  private assertImageGenerationActive(capability: ArtifactRpcCapability): void {
    const active = capability.isOwnerActive
      ? capability.isOwnerActive()
      : capability.expiresAt > this.now()
    if (!active || capability.revoked) {
      throw new RpcHttpError(
        409,
        'OUTCOME_UNKNOWN: The image request may have completed, but the turn ended before the result could be published. Do not retry automatically.'
      )
    }
  }

  private async projectHostCapabilityState(
    sessionBinding: NotebookRpcSessionBinding,
    controlInvocation?: TrustedControlInvocationIdentity
  ): Promise<Readonly<{ capabilities: HostCapabilityProjection; delegationAllowed: boolean }>> {
    const allowsMethod = (method: string): boolean =>
      !sessionBinding.allowedMethods || sessionBinding.allowedMethods.has(method)
    const callerRole = sessionBinding.delegatedWorkRole ?? 'main'
    const hasDelegatedIdentity = Boolean(
      sessionBinding.projectId &&
      sessionBinding.agentFrameId &&
      (callerRole !== 'delegate' || sessionBinding.delegatedWorkAttemptId)
    )
    const hasDelegatedOrigin = sessionBinding.delegatedNotebook
      ? Boolean(sessionBinding.delegatedNotebook.provenanceContext.promptMessageId)
      : Boolean(controlInvocation?.originatingUserMessageId)
    const delegatedWorkReady =
      hasDelegatedIdentity &&
      hasDelegatedOrigin &&
      (sessionBinding.delegatedNotebook
        ? !sessionBinding.delegatedNotebook.revoked &&
          (await sessionBinding.delegatedNotebook.isAttemptWritable())
        : Boolean(sessionBinding.isControl && controlInvocation))
    let delegationAllowed = true
    if (
      callerRole === 'main' &&
      sessionBinding.projectId &&
      this.delegatedWorkService?.isDelegationAllowed
    ) {
      delegationAllowed = await this.delegatedWorkService.isDelegationAllowed({
        projectId: sessionBinding.projectId,
        sessionId: sessionBinding.sessionId
      })
    }

    return {
      delegationAllowed,
      capabilities: projectHostCapabilities({
        callerRole,
        isControl: Boolean(sessionBinding.isControl),
        hasActiveControlInvocation: Boolean(controlInvocation),
        allowsMethod,
        delegatedWorkReady,
        delegationAllowed,
        services: {
          mcp: Boolean(this.connectorService),
          compute: Boolean(this.computeService),
          agents: Boolean(this.agentsService),
          skills:
            Boolean(this.skillsService) &&
            (this.isHostSkillsAvailable?.(sessionBinding.sessionId) ?? true),
          artifacts: Boolean(this.hostArtifacts),
          lineage: Boolean(this.hostLineage),
          frames: Boolean(this.hostFrames),
          sessions: Boolean(this.hostSessions),
          llm: Boolean(this.hostModel) && (await this.hostModel!.isLlmAvailable()),
          currentModel:
            Boolean(this.hostModel) &&
            (await this.hostModel!.isCurrentModelAvailable(sessionBinding.sessionId)),
          listModels: Boolean(this.hostModel) && (await this.hostModel!.isListModelsAvailable()),
          viewImage:
            Boolean(this.hostViewImage) &&
            (await this.hostViewImage!.isAvailable({
              projectId: sessionBinding.projectId,
              sessionId: sessionBinding.sessionId,
              agentFrameId: sessionBinding.agentFrameId,
              attemptId: sessionBinding.delegatedWorkAttemptId,
              role: callerRole
            })),
          delegate: Boolean(this.delegatedWorkService?.delegate),
          children: Boolean(this.delegatedWorkService?.children),
          collect: Boolean(this.delegatedWorkService?.collect),
          stopChild: Boolean(this.delegatedWorkService?.stopChildren),
          sendFrameMessage: Boolean(this.delegatedWorkService?.sendMessage),
          messageReceipt: Boolean(this.delegatedWorkService?.messageReceipt),
          resolveMessage: Boolean(this.delegatedWorkService?.resolveMessage),
          submitOutput: Boolean(this.delegatedWorkService?.submitOutput)
        }
      })
    }
  }

  // Authenticates one HTTP request, dispatches it, and serializes either result or error.
  private async handleRequest(
    lifecycle: NotebookRpcServerLifecycle,
    request: IncomingMessage,
    response: ServerResponse
  ): Promise<void> {
    const disconnect = new AbortController()
    let terminationScope: { projectId: string; sessionId: string } | undefined
    const terminationMetadata = (): {
      manualKernelTerminations?: import('../../shared/notebook-process-monitor').ManualKernelTermination[]
    } => {
      const events =
        terminationScope &&
        this.service.manualKernelTerminations?.(
          terminationScope.projectId,
          terminationScope.sessionId
        )
      return events?.length ? { manualKernelTerminations: events } : {}
    }
    let writeProducerSignal: AbortSignal | undefined
    let releasePackageRequest: (() => void) | undefined
    let removeProducerCancellation: (() => void) | undefined
    let artifactAdmission: ReturnType<PendingRequestBudget['acquire']> | undefined
    let settle!: () => void
    const settled = new Promise<void>((resolve) => {
      settle = resolve
    })
    const activeRequest: NotebookRpcRequestLifecycle = {
      settled,
      settle,
      request,
      response,
      disconnect,
      bodyComplete: false
    }
    const recordStopFailure = (error: unknown): void => {
      if (error instanceof NotebookExecutionStopError && activeRequest.foregroundTurn) {
        const binding = activeRequest.foregroundTurn.binding
        const kernel = notebookErrorRecovery(error)?.kernel
        if (kernel) {
          binding.kernelStopFailures ??= new Set()
          binding.kernelStopFailures.add(error)
        } else binding.stopFailure ??= error
      }
    }
    lifecycle.activeRequests.add(activeRequest)
    const abortDisconnectedRequest = (): void => {
      if (!activeRequest.preserveProviderStoppedWork?.()) disconnect.abort()
    }
    const abortDisconnectedResponse = (): void => {
      if (!response.writableFinished && !activeRequest.preserveProviderStoppedWork?.())
        disconnect.abort()
    }
    const closeIdleResponseDuringShutdown = (): void => {
      if (lifecycle.closing) lifecycle.server.closeIdleConnections()
    }
    request.once('aborted', abortDisconnectedRequest)
    response.once('close', abortDisconnectedResponse)
    response.once('finish', closeIdleResponseDuringShutdown)
    let releaseArtifactRequest: (() => void) | undefined
    let releaseDelegatedNotebookRequest: (() => void) | undefined
    let authenticatedSessionBinding: NotebookRpcSessionBinding | undefined
    let checkMemoryAccess: (() => Promise<void>) | undefined
    try {
      if (lifecycle.closing) {
        disconnect.abort()
        request.destroy()
        response.destroy()
        return
      }
      if (request.method !== 'POST') {
        writeJson(response, 405, { error: 'Notebook RPC only accepts POST requests.' })
        return
      }
      const authorization = request.headers.authorization
      const bearerToken = authorization?.startsWith('Bearer ')
        ? authorization.slice('Bearer '.length)
        : ''
      const artifactCapability = this.artifactRpcCapabilities.get(bearerToken)
      if (artifactCapability) this.assertArtifactCapabilityActive(bearerToken, artifactCapability)
      const hasKnownToken =
        authorization === `Bearer ${this.token}` ||
        this.sessionRpcCapabilities.has(bearerToken) ||
        Boolean(artifactCapability)
      if (!hasKnownToken) {
        closeRequestAfterResponse(request, response)
        writeJson(response, 401, { error: 'Invalid notebook RPC token.' })
        return
      }
      // A session capability can outlive its turn. Snapshot before reading the body so a
      // slow request cannot acquire a later turn's authority after cleanup has returned.
      const initialSessionBinding = this.sessionRpcCapabilities.get(bearerToken)
      const initialProofs = initialSessionBinding?.managedProofs
      const executionReady = initialSessionBinding?.executionReady !== false
      const controlNonce = request.headers['x-open-science-control-invocation']
      const controlAuthority =
        typeof controlNonce === 'string'
          ? initialSessionBinding?.controlInvocations?.get(controlNonce)
          : undefined
      if (initialSessionBinding?.isControl && controlNonce !== undefined && !controlAuthority) {
        throw new RpcHttpError(403, 'The trusted control invocation has expired or is invalid.')
      }
      const initialControlInvocation = controlAuthority?.identity
      const initialSessionId = initialSessionBinding
        ? (this.sessionAliases.get(initialSessionBinding.sessionId) ??
          initialSessionBinding.sessionId)
        : undefined
      const initialTurn = initialSessionId
        ? this.activeArtifactTurnBindings.get(initialSessionId)
        : undefined
      let payload: unknown
      try {
        if (artifactCapability) {
          artifactAdmission = NotebookLocalRpcServer.artifactRequestBudget.acquire(
            `${artifactCapability.projectId}\0${artifactCapability.appSessionId}`
          )
        }
        payload = await readBoundedJsonBody(request, this.requestBytes, {
          onBytes: artifactAdmission?.addBytes
        })
      } catch (error) {
        if (error instanceof SyntaxError) throw new RpcHttpError(400, error.message)
        throw error
      }
      activeRequest.bodyComplete = true
      if (!isRecord(payload) || typeof payload.method !== 'string' || !payload.method.trim()) {
        throw new RpcHttpError(400, 'Notebook RPC payload must include a non-empty method string.')
      }
      const method = payload.method
      activeRequest.method = method
      if (!RPC_METHODS.has(method)) {
        throw new RpcHttpError(404, `Unknown notebook RPC method: ${method}`)
      }
      if (payload.params !== undefined && !isRecord(payload.params)) {
        throw new RpcHttpError(400, 'Notebook RPC params must be an object.')
      }
      let params = isRecord(payload.params) ? payload.params : {}
      if (!executionReady && startsNotebookExecution(method, params)) {
        throw new RpcHttpError(
          409,
          'Notebook execution authority is still being prepared. Execution was not started.'
        )
      }
      if (method === 'hostSdkHelp') delete params.view_image_available
      let hostCapabilities: HostCapabilityProjection | undefined
      let delegationAllowed: boolean | undefined
      if (isArtifactRpcMethod(method)) {
        const acquired = this.acquireArtifactRpcRequest(method, bearerToken, params)
        params = acquired.params
        releaseArtifactRequest = acquired.release
      } else {
        const sessionBinding = this.sessionRpcCapabilities.get(bearerToken)
        if (sessionBinding) {
          if (sessionBinding !== initialSessionBinding)
            throw new RpcHttpError(
              409,
              'Notebook execution authority changed before request admission.'
            )
          authenticatedSessionBinding = sessionBinding
          if (sessionBinding.dispatchScoped && startsNotebookExecution(method, params)) {
            const activeTurn = initialSessionId
              ? this.activeArtifactTurnBindings.get(initialSessionId)
              : undefined
            // A dispatch credential can start execution only in its own active turn.
            // Artifact setup and cleanup can happen before credential rotation.
            if (
              !activeTurn ||
              activeTurn !== initialTurn ||
              activeTurn !== sessionBinding.dispatchArtifactTurn
            )
              throw new RpcHttpError(409, 'Notebook execution turn ended before request admission.')
          }
          // Capture the authenticated turn before any awaited input resolution. A cancelled or
          // replaced turn cannot regain execution authority from a newer binding at dispatch.
          if (
            !sessionBinding.delegatedNotebook &&
            sessionBinding.delegatedWorkRole !== 'delegate' &&
            params.background !== true &&
            [
              'execute',
              'runCell',
              'executeControl',
              'executeShell',
              'restart',
              'requestSessionSecret'
            ].includes(method)
          ) {
            const sessionId =
              this.sessionAliases.get(sessionBinding.sessionId) ?? sessionBinding.sessionId
            const binding = this.activeArtifactTurnBindings.get(sessionId)
            if (sessionId !== initialSessionId || binding !== initialTurn) {
              throw new RpcHttpError(409, 'Notebook execution turn ended before request admission.')
            }
            if (binding) {
              activeRequest.foregroundTurn = {
                sessionId,
                binding
              }
              binding.pendingRequests.set(activeRequest.settled, method)
              writeProducerSignal = this.codeWriteProducerSignal(bearerToken, sessionId)
            }
          }
          if (method === 'beginCodeCell') {
            writeProducerSignal = this.codeWriteProducerSignal(
              bearerToken,
              sessionBinding.sessionId
            )
          }
          if (sessionBinding.allowedMethods && !sessionBinding.allowedMethods.has(method)) {
            throw new RpcHttpError(403, `Notebook RPC capability does not allow ${method}.`)
          }
          if (MEMORY_RPC_METHODS.has(method)) {
            const memorySignal = this.sessionMemorySignal?.(sessionBinding.sessionId)
            checkMemoryAccess = async () => {
              const checkLifetime = (): void => {
                if (this.sessionRpcCapabilities.get(bearerToken) !== sessionBinding) {
                  throw new RpcHttpError(401, 'Invalid notebook RPC token.')
                }
                if (memorySignal?.aborted) {
                  throw new RpcHttpError(403, 'Memory is disabled for this Session.')
                }
                disconnect.signal.throwIfAborted()
              }
              checkLifetime()
              let memoryEnabled = sessionBinding.memoryTools === true
              if (this.isMemoryEnabledForSession) {
                memoryEnabled = false
                try {
                  memoryEnabled = await this.isMemoryEnabledForSession(sessionBinding.sessionId)
                } catch (error) {
                  log.warn('Memory Session gate read failed', errorLogFields(error))
                }
              }
              if (!memoryEnabled)
                throw new RpcHttpError(403, 'Memory is disabled for this Session.')
              checkLifetime()
            }
            await checkMemoryAccess()
          }
          if (initialControlInvocation?.executionMode === 'background') {
            if (method === 'requestUserInput') {
              throw new BackgroundHostMethodUnsafeError('host.requestUserInput')
            }
            if (method === 'agentsCall' && params.op === 'switch') {
              throw new BackgroundHostMethodUnsafeError('host.agents.switch')
            }
            if (method === 'viewImageCall' || method === 'readPdfPageCall') {
              throw new BackgroundHostMethodUnsafeError(
                method === 'viewImageCall' ? 'host.viewImage' : 'host.readPdfPage'
              )
            }
          }
          if (
            (method === 'artifactsCall' || method === 'lineageCall') &&
            !sessionBinding.isControl
          ) {
            throw new RpcHttpError(
              403,
              method === 'lineageCall'
                ? 'host.lineage requires a control-plane REPL capability.'
                : 'host.artifacts requires a control-plane REPL capability.'
            )
          }
          if (method === 'lineageCall') {
            const allowedKeys =
              params.op === 'graph'
                ? new Set(['op', 'version_id', 'options'])
                : new Set(['op', 'version_id'])
            if (Object.keys(params).some((key) => !allowedKeys.has(key))) {
              throw new RpcHttpError(400, 'host.lineage RPC params are invalid.')
            }
          }
          if (method === 'framesCall' && !sessionBinding.isControl) {
            throw new RpcHttpError(403, 'host.frames requires a control-plane REPL capability.')
          }
          if (
            method === 'sessionsCall' &&
            (!sessionBinding.isControl || sessionBinding.delegatedWorkRole === 'delegate')
          ) {
            throw new RpcHttpError(
              403,
              'host.sessions requires a Main control-plane REPL capability.'
            )
          }
          if (
            (method === 'llmCall' ||
              method === 'currentModelCall' ||
              method === 'listModelsCall') &&
            !sessionBinding.isControl
          ) {
            const hostMethod =
              method === 'currentModelCall'
                ? 'host.currentModel'
                : method === 'listModelsCall'
                  ? 'host.listModels'
                  : 'host.llm'
            throw new RpcHttpError(403, `${hostMethod} requires a control-plane REPL capability.`)
          }
          if (
            (method === 'currentModelCall' || method === 'listModelsCall') &&
            Object.keys(params).length > 0
          ) {
            throw new RpcHttpError(
              400,
              `${method === 'currentModelCall' ? 'host.currentModel' : 'host.listModels'} RPC params must be empty.`
            )
          }
          if (method === 'readPdfPageCall') {
            if (
              !sessionBinding.isControl ||
              !controlAuthority?.active ||
              controlAuthority.pdfReadAbortController.signal.aborted ||
              !sessionBinding.projectId
            )
              throw new RpcHttpError(
                403,
                'host.readPdfPage requires an active trusted control invocation.'
              )
            const parsed = z
              .object({
                path: z.string().min(1),
                page: z.number().int().positive(),
                includeImage: z.boolean().optional(),
                control_invocation_id: z.unknown().optional()
              })
              .strict()
              .parse(params)
            params = parsed
          }
          if (method === 'viewImageCall') {
            if (!sessionBinding.isControl || !controlAuthority?.active) {
              throw new RpcHttpError(
                403,
                'host.viewImage requires an active trusted control invocation.'
              )
            }
            const source = isRecord(params.source) ? params.source : undefined
            if (Object.hasOwn(source ?? {}, 'path') && !sessionBinding.executionCwd) {
              throw new RpcHttpError(403, 'host.viewImage requires a trusted execution workspace.')
            }
            if (
              Object.keys(params).some(
                (key) => key !== 'source' && key !== 'options' && key !== 'control_invocation_id'
              )
            ) {
              throw new RpcHttpError(400, 'host.viewImage RPC params are invalid.')
            }
          }
          if (method === 'agentsCall' && params.op === 'switch' && !initialControlInvocation) {
            throw new RpcHttpError(
              403,
              'host.agents.switch requires an active trusted control invocation.'
            )
          }
          if (method === 'capabilitiesCall' || method === 'hostSdkHelp') {
            const state = await this.projectHostCapabilityState(
              sessionBinding,
              initialControlInvocation
            )
            hostCapabilities = state.capabilities
            delegationAllowed = state.delegationAllowed
          }
          if (
            method === 'skillsCall' &&
            !(this.isHostSkillsAvailable?.(sessionBinding.sessionId) ?? true)
          ) {
            throw new RpcHttpError(403, 'host.skills is unavailable for this Agent framework.')
          }
          if (
            method === 'delegatedWorkCall' &&
            !sessionBinding.delegatedNotebook &&
            (!sessionBinding.projectId ||
              !sessionBinding.agentFrameId ||
              !controlAuthority?.active ||
              !initialControlInvocation?.toolInvocationId ||
              !initialControlInvocation.originatingUserMessageId)
          ) {
            throw new RpcHttpError(
              403,
              'host.delegate requires an active trusted control invocation.'
            )
          }
          const delegatedNotebook = sessionBinding.delegatedNotebook
          if (
            delegatedNotebook &&
            (isNotebookLocalRpcMethod(method) ||
              method === 'hostSdkHelp' ||
              method === 'delegatedWorkCall' ||
              method === 'delegatedOutputCall')
          ) {
            if (delegatedNotebook.revoked || !(await delegatedNotebook.isAttemptWritable())) {
              throw new RpcHttpError(
                403,
                `Notebook capability for Attempt ${delegatedNotebook.attemptId} is no longer writable.`
              )
            }
            delegatedNotebook.inFlightRequests += 1
            let released = false
            releaseDelegatedNotebookRequest = () => {
              if (released) return
              released = true
              delegatedNotebook.inFlightRequests -= 1
              if (delegatedNotebook.inFlightRequests === 0) {
                for (const resolve of delegatedNotebook.drainWaiters) resolve()
                delegatedNotebook.drainWaiters.clear()
              }
            }
          }
          // The request body is agent-controlled. Owner fields always come from the unforgeable,
          // per-session capability issued while building this session's Notebook environment.
          const delegatedQuestionInvocationId =
            method === 'requestUserInput' && sessionBinding.delegatedNotebook
              ? `delegated-question:${createHash('sha256')
                  .update(sessionBinding.delegatedNotebook.attemptId)
                  .update('\0')
                  .update(
                    typeof params._appToolRequestId === 'string'
                      ? params._appToolRequestId
                      : JSON.stringify(params.questions)
                  )
                  .digest('hex')}`
              : undefined
          params = {
            ...params,
            sessionId: sessionBinding.sessionId,
            ...(sessionBinding.projectId ? { projectId: sessionBinding.projectId } : {}),
            ...(method === 'viewImageCall' || method === 'readPdfPageCall'
              ? {
                  executionCwd: sessionBinding.executionCwd,
                  controlInvocationId: initialControlInvocation?.toolInvocationId,
                  promptMessageId: initialControlInvocation?.originatingUserMessageId,
                  agentFrameId: sessionBinding.agentFrameId,
                  attemptId: sessionBinding.delegatedWorkAttemptId,
                  role: sessionBinding.delegatedWorkRole ?? 'main'
                }
              : {}),
            ...(method === 'computeCall'
              ? {
                  // Bound by beginControlInvocation; an agent-controlled body value is overwritten.
                  producerRunId: initialControlInvocation?.toolInvocationId
                }
              : {}),
            ...(method === 'agentsCall' || method === 'skillsCall'
              ? {
                  session_id: sessionBinding.sessionId,
                  caller_role:
                    sessionBinding.delegatedWorkRole === 'delegate' ? 'delegate' : 'main',
                  turn_id: initialControlInvocation?.turnId,
                  control_invocation_generation:
                    initialControlInvocation?.controlInvocationGeneration,
                  control_invocation_id: initialControlInvocation?.toolInvocationId,
                  originating_user_message_id: initialControlInvocation?.originatingUserMessageId
                }
              : {}),
            ...(method === 'delegatedWorkCall' || method === 'requestUserInput'
              ? {
                  project_id: sessionBinding.projectId,
                  session_id: sessionBinding.sessionId,
                  frame_id: sessionBinding.agentFrameId,
                  caller_role: sessionBinding.delegatedWorkRole,
                  attempt_id: sessionBinding.delegatedWorkAttemptId,
                  root_execution_id: initialControlInvocation?.rootExecutionId,
                  permissionPrompts: sessionBinding.delegatedNotebook?.permissionPrompts,
                  origin_message_id:
                    sessionBinding.delegatedNotebook?.provenanceContext.promptMessageId ??
                    initialControlInvocation?.originatingUserMessageId,
                  tool_invocation_id:
                    delegatedQuestionInvocationId ??
                    (sessionBinding.delegatedNotebook
                      ? `delegated-notebook-capability:${randomUUID()}`
                      : initialControlInvocation?.toolInvocationId)
                }
              : method === 'delegatedOutputCall'
                ? {
                    project_id: sessionBinding.projectId,
                    session_id: sessionBinding.sessionId,
                    frame_id: sessionBinding.agentFrameId,
                    attempt_id: sessionBinding.delegatedWorkAttemptId,
                    root_execution_id: initialControlInvocation?.rootExecutionId,
                    origin_message_id:
                      sessionBinding.delegatedNotebook?.provenanceContext.promptMessageId ??
                      initialControlInvocation?.originatingUserMessageId
                  }
                : method === 'hostSdkHelp'
                  ? {
                      caller_role: sessionBinding.delegatedWorkRole,
                      _hostCapabilityProjection: hostCapabilities,
                      _delegationAllowed: delegationAllowed,
                      _readPdfPageAvailable: Boolean(
                        sessionBinding.isControl &&
                        controlAuthority?.active &&
                        !controlAuthority.pdfReadAbortController.signal.aborted &&
                        initialControlInvocation?.executionMode !== 'background' &&
                        sessionBinding.projectId &&
                        this.inputRegistry?.openRetainedInput &&
                        (!sessionBinding.allowedMethods ||
                          sessionBinding.allowedMethods.has('readPdfPageCall'))
                      )
                    }
                  : {}),
            ...(MEMORY_RPC_METHODS.has(method)
              ? {
                  sessionId: sessionBinding.sessionId,
                  projectId: sessionBinding.projectId,
                  agentId: this.sessionSpecialists.get(sessionBinding.sessionId),
                  turnId:
                    initialControlInvocation?.turnId ??
                    this.activeArtifactTurnBindings.get(sessionBinding.sessionId)?.provenanceContext
                      .promptMessageId
                }
              : {})
          }
        } else {
          if (authorization !== `Bearer ${this.token}`) {
            throw new RpcHttpError(401, 'Invalid notebook RPC token.')
          }
          if (
            CONTROL_RPC_METHODS.has(method) ||
            startsNotebookExecution(method, params) ||
            SKILL_IMPORT_RPC_METHODS.has(method) ||
            PLAN_RPC_METHODS.has(method) ||
            method === 'delegatedOutputCall'
          ) {
            throw new RpcHttpError(401, 'A session-bound notebook RPC token is required.')
          }
        }
      }
      // Resolve pre-session aliases before the runtime service looks up persistent state.
      if (method === 'planCall' && lifecycle.closing) disconnect.abort()
      let resolvedParams = { ...this.resolveSessionAlias(params) }
      delete resolvedParams.rootExecutionId
      // Background control runs also retain their submitting execution; they must never borrow
      // a later foreground turn's delegation authority when their queued work starts.
      if (
        method === 'executeControl' &&
        initialTurn &&
        initialSessionBinding?.delegatedWorkRole !== 'delegate'
      ) {
        resolvedParams.rootExecutionId = initialTurn.ownerExecutionId
      }
      delete resolvedParams.executionInvocationId
      delete resolvedParams.registeredHelperSkillIds
      const authenticatedBinding = authenticatedSessionBinding
      if (authenticatedBinding?.delegatedNotebook && isNotebookLocalRpcMethod(method)) {
        resolvedParams = {
          ...resolvedParams,
          sessionId: authenticatedBinding.sessionId,
          projectId: authenticatedBinding.projectId,
          workspaceCwd: authenticatedBinding.delegatedNotebook.workspaceCwd,
          provenanceContext: authenticatedBinding.delegatedNotebook.provenanceContext,
          delegatedWorkAttemptId: authenticatedBinding.delegatedNotebook.attemptId
        }
      }
      if (
        authenticatedBinding &&
        !authenticatedBinding.delegatedNotebook &&
        (method === 'executeControl' ||
          (resolvedParams.background === true &&
            (method === 'execute' || method === 'executeShell')))
      ) {
        // These Runs can become the source of result-delivery authority, including REPL Runs
        // that submit Compute Jobs. Only the turn captured with the authenticated request can
        // supply provenance. A body or a later active turn cannot supply the missing identity.
        resolvedParams.provenanceContext = initialTurn?.provenanceContext
      }
      if (authenticatedBinding?.agentFrameId && isNotebookLocalRpcMethod(method)) {
        const resolvedSessionId = resolvedParams.sessionId
        const activeContext =
          typeof resolvedSessionId === 'string'
            ? this.activeArtifactTurnBindings.get(resolvedSessionId)?.provenanceContext
            : undefined
        const hasProvenRootOwner =
          typeof resolvedSessionId === 'string' &&
          (this.sessionAliases.get(authenticatedBinding.sessionId) ??
            authenticatedBinding.sessionId) === resolvedSessionId &&
          authenticatedBinding.agentFrameId === `root-frame-${authenticatedBinding.sessionId}`
        if (
          !authenticatedBinding.delegatedNotebook &&
          (!authenticatedBinding.allowedMethods ||
            authenticatedBinding.allowedMethods === CONTROL_RPC_METHODS) &&
          authenticatedBinding.delegatedWorkRole !== 'delegate' &&
          hasProvenRootOwner &&
          typeof resolvedSessionId === 'string' &&
          activeContext &&
          activeContext.agentFrameId === activeContext.rootFrameId
        ) {
          authenticatedBinding.sessionId = resolvedSessionId
          authenticatedBinding.agentFrameId = activeContext.agentFrameId
        }
        if (
          !authenticatedBinding.delegatedNotebook &&
          activeContext &&
          activeContext.agentFrameId !== authenticatedBinding.agentFrameId
        ) {
          throw new RpcHttpError(403, 'Notebook RPC capability does not match active Agent Frame.')
        }
        if (method === 'getBackgroundRun' || method === 'cancelBackgroundRun') {
          resolvedParams = {
            ...resolvedParams,
            agentFrameId: authenticatedBinding.agentFrameId
          }
        }
      }
      if (
        authenticatedBinding &&
        !authenticatedBinding.isControl &&
        ((authenticatedBinding.delegatedWorkRole === 'main' &&
          !authenticatedBinding.allowedMethods) ||
          authenticatedBinding.delegatedNotebook) &&
        typeof resolvedParams.sessionId === 'string' &&
        (method === 'execute' || method === 'executeControl' || method === 'executeShell')
      ) {
        let executionInvocationId: string | undefined
        const proofs = authenticatedBinding.managedProofs
        // A request already in flight cannot switch authorization modes while its body arrives.
        if (proofs !== initialProofs)
          throw new RpcHttpError(
            409,
            'Notebook execution authority changed before request admission.'
          )
        if (proofs) {
          const proof = request.headers[notebookExecutionProofHeader]
          const grant = typeof proof === 'string' ? proofs.get(proof) : undefined
          if (
            !grant ||
            typeof proof !== 'string' ||
            this.sessionRpcCapabilities.get(bearerToken) !== authenticatedBinding ||
            grant.method !== method ||
            (authenticatedBinding.delegatedNotebook ??
              this.activeArtifactTurnBindings.get(resolvedParams.sessionId)) !== grant.turn ||
            managedExecutionFingerprint(method, resolvedParams) !== grant.inputFingerprint
          )
            throw new RpcHttpError(403, 'No current approval for this call.')
          proofs.delete(proof)
          executionInvocationId = grant.executionInvocationId
        } else {
          if (request.headers[notebookExecutionProofHeader] !== undefined)
            throw new RpcHttpError(403, 'No current approval for this call.')
          if (!authenticatedBinding.delegatedNotebook)
            executionInvocationId = this.claimExecutionAuthorization(
              resolvedParams.sessionId,
              method,
              resolvedParams
            )
        }
        if (executionInvocationId) {
          resolvedParams = { ...resolvedParams, executionInvocationId }
        }
      }
      if (
        authenticatedBinding &&
        method === 'bindRuntime' &&
        typeof resolvedParams.sessionId === 'string' &&
        this.claimRuntimeBindingAdmission(
          resolvedParams.sessionId,
          resolvedParams,
          authenticatedBinding
        )
      ) {
        markRuntimeBindingHostAdmission(resolvedParams)
      }
      if (authenticatedBinding?.delegatedNotebook && isNotebookLocalRpcMethod(method)) {
        markTrustedNotebookBindingPermissionPrompts(
          resolvedParams,
          authenticatedBinding.delegatedNotebook.permissionPrompts
        )
      }
      writeProducerSignal?.throwIfAborted()
      const executionIntent = authenticatedBinding?.isControl
        ? controlAuthority?.intent
        : authenticatedBinding?.executionIntent
      const executionCredential = authenticatedBinding?.isControl
        ? controlAuthority?.credential
        : authenticatedBinding
          ? bearerToken
          : undefined
      const userCancellation =
        executionCredential && executionIntent?.userCancellationSignal(executionCredential)
      const startsDerivedWork =
        (method === 'agentsCall' && resolvedParams.op === 'switch') ||
        (method === 'delegatedWorkCall' &&
          resolvedParams.operation !== 'stop_children' &&
          (resolvedParams.op === undefined ||
            resolvedParams.op === 'delegate' ||
            resolvedParams.op === 'send_message'))
      if (authenticatedBinding?.isControl && startsDerivedWork && !controlAuthority?.active)
        throw new RpcHttpError(403, 'New execution requires an exact trusted control invocation.')
      if (startsDerivedWork) executionIntent?.assertDispatch(executionCredential, method)
      if (executionIntent) {
        if (startsNotebookExecution(method, resolvedParams))
          executionIntent.assertDispatch(executionCredential, method)
        markNotebookExecutionIntent(resolvedParams, executionIntent, executionCredential)
        if (
          ['execute', 'runCell', 'executeControl', 'executeShell'].includes(method) &&
          executionCredential
        )
          activeRequest.preserveProviderStoppedWork =
            executionIntent.captureProviderStopProof(executionCredential)
      }
      if (writeProducerSignal && activeRequest.preserveProviderStoppedWork) {
        const producerSignal = writeProducerSignal
        const executionCancellation = new AbortController()
        const abortProducer = (): void => {
          if (!activeRequest.preserveProviderStoppedWork?.())
            executionCancellation.abort(producerSignal.reason)
        }
        producerSignal.addEventListener('abort', abortProducer, { once: true })
        removeProducerCancellation = () =>
          producerSignal.removeEventListener('abort', abortProducer)
        writeProducerSignal = executionCancellation.signal
      }
      // Host/control methods remain independent of the Notebook runtime, including feedback reads.
      if (
        isNotebookLocalRpcMethod(method) &&
        typeof resolvedParams.projectId === 'string' &&
        typeof resolvedParams.sessionId === 'string'
      )
        terminationScope = {
          projectId: resolvedParams.projectId,
          sessionId: resolvedParams.sessionId
        }
      const dispatchSignals = [
        disconnect.signal,
        ...(method === 'readPdfPageCall' && controlAuthority
          ? [controlAuthority.pdfReadAbortController.signal]
          : []),
        ...(userCancellation ? [userCancellation] : []),
        ...(writeProducerSignal ? [writeProducerSignal] : []),
        ...(authenticatedBinding?.capabilityLifetime
          ? [authenticatedBinding.capabilityLifetime.signal]
          : [])
      ]
      const dispatchSignal =
        dispatchSignals.length === 1 ? dispatchSignals[0] : AbortSignal.any(dispatchSignals)
      if (method === 'readPdfPageCall') {
        const { result, input } = await this.readRegisteredPdfPage(resolvedParams, dispatchSignal)
        dispatchSignal.throwIfAborted()
        controlAuthority?.recordInputRead?.(input)
        writeJson(response, 200, { result, ...terminationMetadata() })
        return
      }
      const names = resolvedParams.requiredEnvVars
      delete resolvedParams.requiredEnvVars
      const { sessionSecrets } = this
      let resolveSessionEnv: ResolveSessionEnvironment | undefined
      const execution =
        method === 'execute' || method === 'executeControl' || method === 'executeShell'
      const credentialScope =
        authenticatedBinding?.projectId &&
        !authenticatedBinding.allowedMethods &&
        !authenticatedBinding.isControl &&
        !authenticatedBinding.delegatedNotebook &&
        authenticatedBinding.delegatedWorkRole === 'main' &&
        initialSessionId &&
        resolvedParams.sessionId === initialSessionId &&
        initialTurn &&
        initialTurn.projectId === authenticatedBinding.projectId &&
        this.activeArtifactTurnBindings.get(initialSessionId) === initialTurn &&
        resolvedParams.background !== true
          ? { projectId: authenticatedBinding.projectId, sessionId: initialSessionId }
          : undefined
      const availableNames = (): string[] =>
        credentialScope &&
        !dispatchSignal.aborted &&
        this.activeArtifactTurnBindings.get(credentialScope.sessionId) === initialTurn
          ? (sessionSecrets?.availableGrants(credentialScope).map((g) => g.envVar) ?? [])
          : []
      if (method === 'requestSessionSecret' || names !== undefined) {
        if (!credentialScope || !initialTurn)
          throw new RpcHttpError(
            403,
            'Session credentials require an active foreground Agent turn.'
          )
        if (method === 'requestSessionSecret') {
          const result = sessionSecrets
            ? await sessionSecrets.request(
                credentialScope,
                initialTurn.provenanceContext.promptMessageId,
                resolvedParams,
                dispatchSignal
              )
            : { status: 'requires-user', reason: 'approval-surface-unavailable' }
          writeJson(response, 200, { result })
          return
        }
        if (!execution) throw new RpcHttpError(400, 'Invalid credential execution target.')
        const available = availableNames()
        if (!validSecretSelection(names) || names.some((name) => !available.includes(name))) {
          writeJson(response, 400, {
            error: 'Session credential unavailable. Check requiredEnvVars before execution.',
            ...terminationMetadata()
          })
          return
        }
        if (names.length) resolveSessionEnv = sessionSecrets?.select(credentialScope, names)
      }
      const packageTurn =
        authenticatedBinding &&
        !authenticatedBinding.delegatedNotebook &&
        authenticatedBinding.delegatedWorkRole !== 'delegate'
          ? initialTurn?.packageState
          : undefined
      if (blockedByPackageRefusal(packageTurn, method, resolvedParams)) {
        throw new RpcHttpError(
          409,
          'Package operation stopped before installation. Wait for a new user request. Do not retry or reset the kernel.'
        )
      }
      if (
        packageTurn &&
        method === 'managePackages' &&
        packageTurn.successfulInstalls?.has(installRequestKey(resolvedParams))
      ) {
        throw new RpcHttpError(
          409,
          'This install already succeeded in this turn. Verify with inspect_packages or notebook_execute.'
        )
      }
      if (
        packageTurn &&
        method === 'managePackages' &&
        typeof resolvedParams.language === 'string'
      ) {
        const language = resolvedParams.language
        const target = packageTurn.packageRetryTarget
        if (target) {
          if (language !== target.language)
            throw new RpcHttpError(409, 'Package retry language changed.')
          resolvedParams.expectedRuntimeId = target.runtimeId
        }
        const pending = (packageTurn.pendingPackageLanguages ??= new Set())
        if (pending.has(language)) {
          throw new RpcHttpError(
            409,
            'A package operation is already in progress. Wait for its result.'
          )
        }
        pending.add(language)
        releasePackageRequest = () => pending.delete(language)
      }
      const result =
        method === 'capabilitiesCall'
          ? hostCapabilities
          : isNotebookLocalRpcMethod(method) && method !== 'requestNetworkAccess'
            ? await withDataRootWrite(() =>
                this.dispatch(
                  method,
                  resolvedParams,
                  dispatchSignal,
                  checkMemoryAccess,
                  undefined,
                  method === 'executeControl'
                    ? (error) => {
                        recordStopFailure(error)
                        activeRequest.settle()
                      }
                    : method === 'executeShell'
                      ? recordStopFailure
                      : undefined,
                  artifactCapability,
                  undefined,
                  resolveSessionEnv
                )
              )
            : await this.dispatch(
                method,
                resolvedParams,
                dispatchSignal,
                checkMemoryAccess,
                artifactAdmission?.addBytes,
                undefined,
                artifactCapability,
                method === 'mcpCall' && authenticatedBinding?.isControl && controlAuthority?.active
                  ? (id) => {
                      if (
                        controlAuthority.active &&
                        id.length > 0 &&
                        id.length <= 512 &&
                        controlAuthority.connectorAttempts.size <
                          NOTEBOOK_RUN_CONNECTOR_ATTEMPT_LIMIT
                      )
                        controlAuthority.connectorAttempts.add(id)
                    }
                  : undefined
              )

      if (packageTurn && isRecord(result) && result.ok === true) {
        recordPackageMutation(packageTurn, method, resolvedParams)
      }
      if (
        packageTurn &&
        method === 'managePackages' &&
        isRecord(result) &&
        result.ok === false &&
        result.installerStarted === false &&
        (result.reason === 'kernel_cleanup_unverified' ||
          result.reason === 'kernel_record_unreadable' ||
          result.reason === 'kernel_in_use') &&
        typeof resolvedParams.language === 'string'
      ) {
        packageTurn.refusedPackageLanguages ??= new Map()
        const environment =
          isRecord(result.target) &&
          result.target.runtimeSource === 'managed' &&
          typeof result.target.environmentName === 'string'
            ? result.target.environmentName
            : undefined
        packageTurn.refusedPackageLanguages.set(resolvedParams.language, environment)
      }
      // Hints travel only with this authenticated RPC reply, never with a stored Run.
      const credentialNotice =
        execution && credentialScope
          ? sessionCredentialNotice(
              result,
              resolvedParams[method === 'executeShell' ? 'command' : 'code'],
              Array.isArray(names) ? names : [],
              availableNames()
            )
          : undefined
      writeJson(response, 200, {
        result,
        ...(credentialNotice ? { credentialNotice } : {}),
        ...terminationMetadata()
      })
    } catch (error) {
      recordStopFailure(error)
      // A captured control completion belongs to the approved handoff, not to this legacy RPC
      // caller. Do not serialize it as a tool error (or any result): cancellation of the old prompt
      // closes this request, at which point the transport ownership has been released.
      if (error instanceof NotebookControlCompletionCapturedError) {
        response.destroy()
        return
      }
      if (response.destroyed) return
      const message = error instanceof Error ? error.message : String(error)
      const admissionRecovery =
        error instanceof NotebookExecutionAdmissionError && error.recovery.memoryRejectionCode
          ? executionRecoveryContext(error.recovery)
          : undefined
      const recovery = executionRecoveryContext(notebookErrorRecovery(error))
      const serializedError = admissionRecovery
        ? {
            code: admissionRecovery.memoryRejectionCode,
            message:
              error instanceof Error
                ? error.message.replace(/^NOTEBOOK_MEMORY_[A-Z]+: /, '')
                : message,
            recovery: {
              execution: admissionRecovery.execution,
              retryAfter: admissionRecovery.retryAfter,
              guidance: admissionRecovery.guidance
            }
          }
        : recovery
          ? { code: 'notebook-kernel-exited', message, recovery }
          : error instanceof NotebookBackgroundRunError
            ? { ...error.detail, message }
            : error instanceof BackgroundHostMethodUnsafeError
              ? error.detail
              : error instanceof PlanCommandError || error instanceof ImageModelError
                ? {
                    code: error.code,
                    message,
                    ...(error instanceof ImageModelError ? { imageError: error.detail } : {})
                  }
                : error instanceof StructuredOutputError
                  ? {
                      code: error.code,
                      message,
                      ...(error.keyword ? { keyword: error.keyword } : {}),
                      ...(error.instancePath !== undefined
                        ? { instance_path: error.instancePath }
                        : {}),
                      ...(error.property ? { property: error.property } : {})
                    }
                  : message

      if (
        !activeRequest.bodyComplete ||
        error instanceof ResourceBudgetExceededError ||
        error instanceof PendingRequestLimitError
      ) {
        closeRequestAfterResponse(request, response)
      }

      const connectorErrorCode =
        activeRequest.method === 'mcpCall'
          ? this.connectorService?.errorCategory?.(error)
          : undefined
      writeJson(
        response,
        error instanceof RpcHttpError
          ? error.statusCode
          : error instanceof ImageModelError &&
              error.httpStatus !== undefined &&
              error.httpStatus >= 400
            ? error.httpStatus
            : MEMORY_RPC_METHODS.has(activeRequest.method ?? '') &&
                error instanceof Error &&
                error.message === 'Memory is turned off.'
              ? 403
              : error instanceof ResourceBudgetExceededError
                ? 413
                : error instanceof PendingRequestLimitError
                  ? 429
                  : 500,
        {
          error: serializedError,
          ...(connectorErrorCode && { code: connectorErrorCode }),
          ...terminationMetadata()
        }
      )
    } finally {
      releasePackageRequest?.()
      removeProducerCancellation?.()
      request.off('aborted', abortDisconnectedRequest)
      response.off('close', abortDisconnectedResponse)
      lifecycle.activeRequests.delete(activeRequest)
      activeRequest.foregroundTurn?.binding.pendingRequests.delete(activeRequest.settled)
      activeRequest.settle()
      releaseArtifactRequest?.()
      artifactAdmission?.release()
      releaseDelegatedNotebookRequest?.()
    }
  }

  private async readRegisteredPdfPage(
    params: Record<string, unknown>,
    signal: AbortSignal
  ): Promise<{
    input: NotebookRunInputFile
    result: { page: number; pageCount: number; text: string; truncated: boolean; image?: string }
  }> {
    const schema = z
      .object({
        path: z.string().min(1),
        page: z.number().int().positive(),
        includeImage: z.boolean().optional(),
        control_invocation_id: z.unknown().optional(),
        projectId: z.string().min(1),
        sessionId: z.string().min(1),
        executionCwd: z.string().optional(),
        controlInvocationId: z.string().min(1),
        promptMessageId: z.string().optional(),
        agentFrameId: z.string().optional(),
        attemptId: z.string().optional(),
        role: z.enum(['main', 'delegate']).optional()
      })
      .strict()
    const request = schema.passthrough().parse(params)
    if (!this.inputRegistry?.openRetainedInput)
      throw new Error('Registered Notebook inputs are unavailable.')
    // REPL path.resolve() expands an attachment alias against the bound execution directory.
    // Keep traversal visible to the registry, which opens only registered immutable versions.
    let notebookPath = request.path
    if (request.executionCwd && isAbsolute(request.path)) {
      const segments = request.path.replaceAll(sep, '/').split('/')
      const alias = relative(request.executionCwd, request.path).replaceAll(sep, '/')
      // The registry accepts portable aliases. Leave ambiguous POSIX filenames
      // absolute so a literal backslash cannot select a different registered file.
      if (!segments.includes('..') && !alias.includes('\\')) notebookPath = alias
    }
    const lease = await this.inputRegistry.openRetainedInput(
      request.projectId,
      request.sessionId,
      notebookPath
    )
    try {
      let bytes: Promise<Uint8Array> | undefined
      const source = {
        size: lease.size,
        readBytes: async () =>
          new Uint8Array(
            await (bytes ??= lease.size
              ? lease.readRange(0, lease.size)
              : Promise.resolve(new Uint8Array()))
          )
      }
      let result: Awaited<ReturnType<typeof extractPdfTextPages>>
      try {
        result = await extractPdfTextPages(lease.path, [request.page], undefined, signal, source)
      } catch (error) {
        signal.throwIfAborted()
        if (
          error instanceof Error &&
          /^Requested PDF page must be between 1 and \d+\.$/u.test(error.message)
        )
          throw error
        throw new Error('Could not read the selected PDF page.')
      }
      await lease.verifyUnchanged()
      let image: string | undefined
      if (request.includeImage) {
        try {
          if (!this.hostViewImage || !request.executionCwd)
            throw new Error('Visual inspection is unavailable.')
          await this.hostViewImage.stage(
            { path: request.path },
            {},
            {
              projectId: request.projectId,
              sessionId: request.sessionId,
              agentFrameId: request.agentFrameId,
              attemptId: request.attemptId,
              role: request.role,
              executionCwd: request.executionCwd,
              controlInvocationId: request.controlInvocationId,
              signal
            },
            async (_filePath, _options, imageSignal) => {
              const rendered = await renderPdfPagePreviews(
                lease.path,
                [request.page],
                Math.ceil((MAX_ACP_MESSAGE_IMAGE_BYTES_PER_MESSAGE * 4) / 3),
                imageSignal,
                source
              )
              const preview = rendered.media[0]
              if (!preview) throw new Error('PDF page image could not be prepared.')
              const dimensions = readRasterImageDimensions(
                Buffer.from(preview.data, 'base64'),
                'image/jpeg'
              )
              if (!dimensions) throw new Error('PDF page image dimensions are unavailable.')
              await lease.verifyUnchanged()
              return {
                data: preview.data,
                mimeType: 'image/jpeg',
                originalSize: dimensions,
                outputSize: dimensions
              }
            },
            async () => ({
              path: lease.path,
              size: lease.size,
              readRange: (begin, end) => lease.readRange(begin, end),
              verifyUnchanged: () => lease.verifyUnchanged(),
              close: async () => {}
            })
          )
          image = 'attached'
        } catch {
          signal.throwIfAborted()
          image = 'Visual inspection is unavailable for this page or model.'
        }
      }
      return {
        input: lease.input,
        result: {
          page: request.page,
          pageCount: result.pageCount,
          text: result.pages[0]?.text ?? '',
          truncated: result.truncated,
          ...(image ? { image } : {})
        }
      }
    } finally {
      await lease.close()
    }
  }

  // Maps the narrow RPC method names to strongly-typed runtime service calls.
  private async dispatch(
    method: string,
    params: Record<string, unknown>,
    signal: AbortSignal,
    checkMemoryAccess?: () => Promise<void>,
    onArtifactMetadataBytes?: (bytes: number) => void,
    onExecutionSettled?: (error?: unknown) => void,
    artifactCapability?: ArtifactRpcCapability,
    recordConnectorAttempt?: ConnectorCallContext['recordConnectorAttempt'],
    resolveSessionEnv?: ResolveSessionEnvironment
  ): Promise<unknown> {
    if (WSL_SETUP_RPC_METHODS.has(method)) {
      if (!this.wslSetup || !this.wslSetupSessions) {
        throw new RpcHttpError(403, 'WSL setup tools are unavailable.')
      }
      if (this.wslSetupPreviewAvailable?.() !== true) {
        throw new RpcHttpError(403, 'WSL setup preview is unavailable on this host.')
      }
      const sessionId = typeof params.sessionId === 'string' ? params.sessionId : undefined
      if (!sessionId || !(await this.wslSetupSessions.isBound(sessionId))) {
        throw new RpcHttpError(403, 'WSL setup tools require a bound local setup Session.')
      }
      if (method === 'wslSetupDiagnostics') {
        await this.wslSetup.probe()
        return this.wslSetup.createSupportHandoff()
      }
      if (method === 'wslSetupInstallPlatform') return this.wslSetup.installPlatform()
      if (method === 'wslSetupInstallRecommendedDistro') {
        return this.wslSetup.installRecommendedDistro()
      }
      if (method === 'wslSetupSelectProfile') {
        if (
          typeof params.expectedRevision !== 'number' ||
          !Number.isSafeInteger(params.expectedRevision) ||
          params.expectedRevision !== this.wslSetup.getStatus().revision
        ) {
          throw new RpcHttpError(409, 'WSL_SETUP_DIAGNOSTICS_STALE')
        }
        if (typeof params.distro !== 'string' || typeof params.user !== 'string') {
          throw new RpcHttpError(400, 'WSL setup profile is invalid.')
        }
        const request = { distro: params.distro, user: params.user }
        return this.wslSetup.selectAtRevision
          ? this.wslSetup.selectAtRevision(request, params.expectedRevision)
          : this.wslSetup.select(request)
      }
      if (params.target === 'powershell') {
        if (params.distro !== undefined || params.user !== undefined) {
          throw new RpcHttpError(400, 'A PowerShell terminal does not accept a distro or user.')
        }
        if (!this.openWslSetupPowerShellTerminal) {
          throw new RpcHttpError(503, 'The WSL setup PowerShell terminal is unavailable.')
        }
        await this.openWslSetupPowerShellTerminal()
        return Object.freeze({ target: 'powershell', state: 'opened' })
      }
      if (params.target !== 'distro' || typeof params.distro !== 'string') {
        throw new RpcHttpError(400, 'WSL setup terminal target is invalid.')
      }
      if (params.user !== undefined && typeof params.user !== 'string') {
        throw new RpcHttpError(400, 'WSL setup terminal user is invalid.')
      }
      return Object.freeze({
        target: 'distro',
        snapshot: await this.wslSetup.openTerminal({
          distro: params.distro,
          ...(typeof params.user === 'string' ? { user: params.user } : {})
        })
      })
    }
    if (MEMORY_RPC_METHODS.has(method)) {
      if (!this.memoryService) throw new Error('Memory service is not configured.')
      if (typeof params.sessionId !== 'string') {
        throw new RpcHttpError(403, 'Memory RPC requires a trusted session binding.')
      }
      if (typeof params.projectId !== 'string') {
        throw new RpcHttpError(403, 'Memory RPC requires a trusted project binding.')
      }
      const context: MemoryAgentContext = {
        projectId: params.projectId,
        sessionId: params.sessionId,
        ...(typeof params.agentId === 'string' ? { agentId: params.agentId } : {}),
        ...(typeof params.turnId === 'string' ? { turnId: params.turnId } : {})
      }
      if (method === 'memoryListCategories') {
        return this.memoryService.listCategoriesForAgent(context, checkMemoryAccess)
      }
      if (method === 'memorySearch') {
        return this.memoryService.searchForAgent(
          parseRpcParams(() =>
            memoryAgentSearchRequestSchema.parse({
              query: params.query,
              categoryIds: params.categoryIds,
              limit: params.limit
            })
          ),
          context,
          checkMemoryAccess
        )
      }
      return this.memoryService.rememberForAgent(
        parseRpcParams(() =>
          memoryAgentRememberRequestSchema.parse({
            categoryId: params.categoryId,
            content: params.content,
            analysis: params.analysis
          })
        ),
        context,
        checkMemoryAccess
      )
    }

    // Artifact stdio/HTTP MCP handlers cannot own SQLite connections. Route the trusted run-bound
    // save envelope back into the main process, where the Provenance repository owns transactions,
    // immutable Version publication, and idempotency.
    if (method === 'artifactSaveVersion') {
      if (!this.artifactProvenance?.saveVersion) throw new Error('Artifact save is unavailable.')
      const request = artifactSaveRequestSchema.parse(params)
      const sourceScope = params.sourceScope as ArtifactWriteSourceScope
      // Read current host-owned grants, never caller hints or a turn-start snapshot. Relative
      // sources keep their original authority and cannot traverse into granted external folders.
      const grantedImportRoots =
        request.source.kind === 'localPath' && isAbsolute(request.source.path)
          ? ((await this.authorizedDirectories?.())?.directories.map((root) => root.path) ?? [])
          : []
      return this.artifactProvenance.saveVersion(
        request,
        { ...sourceScope, grantedImportRoots },
        signal,
        onArtifactMetadataBytes
      )
    }

    if (method === 'imageGenerate') {
      const capability = artifactCapability
      if (!capability) throw new RpcHttpError(401, 'Invalid Artifact RPC capability.')
      return this.imageGenerate(params, capability, signal)
    }

    if (method === 'skillImport') {
      if (!this.skillImporter) throw new Error('Conversation Skill import is not configured.')
      if (
        typeof params.sessionId === 'string' &&
        typeof params.githubUrl === 'string' &&
        params.turnToken === undefined &&
        params.attachmentUri === undefined
      ) {
        const request: ConversationSkillImportRequest = {
          sessionId: params.sessionId,
          githubUrl: params.githubUrl
        }
        return this.skillImporter.request(request)
      }
      if (
        typeof params.sessionId !== 'string' ||
        params.githubUrl !== undefined ||
        typeof params.turnToken !== 'string' ||
        typeof params.attachmentUri !== 'string'
      ) {
        throw new RpcHttpError(
          400,
          'Skill import RPC params must include sessionId and exactly one supported source.'
        )
      }
      const request: ConversationSkillImportRequest = {
        sessionId: params.sessionId,
        turnToken: params.turnToken,
        attachmentUri: params.attachmentUri
      }
      return this.skillImporter.request(request)
    }

    if (method === 'planCall') {
      if (!this.planService) throw new Error('Session Plan service is not configured.')
      if (
        typeof params.projectId !== 'string' ||
        typeof params.sessionId !== 'string' ||
        !['generate', 'approve', 'reject', 'updateStepStatus'].includes(String(params.operation))
      ) {
        throw new RpcHttpError(400, 'Session Plan RPC params are invalid.')
      }
      return this.planService.call({
        projectId: params.projectId,
        sessionId: params.sessionId,
        operation: params.operation as 'generate' | 'approve' | 'reject' | 'updateStepStatus',
        input: params.input,
        signal
      })
    }

    if (method === 'requestUserInput') {
      const request = sanitizeAgentUserChoiceRequest(params)
      if (!request)
        throw new RpcHttpError(
          400,
          `Invalid user choice request: expected ${AGENT_USER_CHOICE_REQUEST_CONTRACT}.`
        )
      if (params.caller_role === 'delegate') {
        if (!this.delegatedWorkService?.requestUserInput) {
          throw new Error('Delegated user input is not configured.')
        }
        const projectId = typeof params.project_id === 'string' ? params.project_id : ''
        const sessionId = typeof params.session_id === 'string' ? params.session_id : ''
        const frameId = typeof params.frame_id === 'string' ? params.frame_id : ''
        const attemptId = typeof params.attempt_id === 'string' ? params.attempt_id : ''
        const originMessageId =
          typeof params.origin_message_id === 'string' ? params.origin_message_id : ''
        const toolInvocationId =
          typeof params.tool_invocation_id === 'string' ? params.tool_invocation_id : ''
        if (
          !projectId ||
          !sessionId ||
          !frameId ||
          !attemptId ||
          !originMessageId ||
          !toolInvocationId
        ) {
          throw new RpcHttpError(403, 'delegated user question capability identity is incomplete.')
        }
        const caller: AuthenticatedDelegateCaller = {
          session: { projectId, sessionId },
          frameId,
          attemptId,
          role: 'delegate',
          permissionPrompts: params.permissionPrompts === 'none' ? 'none' : undefined,
          originMessageId,
          toolInvocationId
        }
        const intent = notebookExecutionIntent(params)
        if (intent) markNotebookExecutionIntent(caller, intent)
        return this.delegatedWorkService.requestUserInput(caller, request, toolInvocationId)
      }
      if (!this.requestUserInput) throw new Error('User input is not configured.')
      return this.requestUserInput(request)
    }

    if (method === 'artifactsCall') {
      if (!this.hostArtifacts) throw new Error('Host Artifact reads are not configured.')
      const projectId = typeof params.projectId === 'string' ? params.projectId : ''
      const sessionId = typeof params.sessionId === 'string' ? params.sessionId : ''
      if (!projectId || !sessionId) {
        throw new RpcHttpError(403, 'Host Artifact reads require a session-bound Project scope.')
      }
      const context = { projectId, sessionId }
      if (params.op === 'list') return this.hostArtifacts.list(params.options, context)
      if (params.op === 'path') {
        return this.hostArtifacts.resolvePath(params.version_id, context)
      }
      throw new RpcHttpError(400, 'Unknown host Artifact operation.')
    }

    if (method === 'lineageCall') {
      if (!this.hostLineage) throw new Error('Host Lineage reads are not configured.')
      const projectId = typeof params.projectId === 'string' ? params.projectId : ''
      const sessionId = typeof params.sessionId === 'string' ? params.sessionId : ''
      if (!projectId || !sessionId) {
        throw new RpcHttpError(403, 'Host Lineage reads require a session-bound Project scope.')
      }
      const context = { projectId, sessionId }
      if (params.op === 'graph') {
        return this.hostLineage.graph(params.version_id, params.options, context)
      }
      if (params.op === 'get') return this.hostLineage.get(params.version_id, context)
      throw new RpcHttpError(400, 'Unknown host.lineage operation.')
    }

    if (method === 'framesCall') {
      if (!this.hostFrames) throw new Error('Host Frame reads are not configured.')
      const projectId = typeof params.projectId === 'string' ? params.projectId : ''
      const sessionId = typeof params.sessionId === 'string' ? params.sessionId : ''
      if (!projectId || !sessionId) {
        throw new RpcHttpError(403, 'Host Frame reads require a session-bound Project scope.')
      }
      const context = { projectId, sessionId }
      if (params.op === 'list') return this.hostFrames.list(params.options, context)
      if (params.op === 'get') return this.hostFrames.get(params.frame_id, params.options, context)
      throw new RpcHttpError(400, 'Unknown host Frame operation.')
    }

    if (method === 'sessionsCall') {
      if (!this.hostSessions) throw new Error('Host Session diagnostics are not configured.')
      const projectId = typeof params.projectId === 'string' ? params.projectId : ''
      const sessionId = typeof params.sessionId === 'string' ? params.sessionId : ''
      if (!projectId || !sessionId) {
        throw new RpcHttpError(
          403,
          'Host Session diagnostics require a session-bound Project scope.'
        )
      }
      const context = { projectId, sessionId, callerRole: 'main' as const }
      if (params.op === 'list') return this.hostSessions.list(params.options, context)
      if (params.op === 'inspect') return this.hostSessions.inspect(params.session_id, context)
      if (params.op === 'read' && this.hostSessions.read)
        return this.hostSessions.read(params.session_id, params.options, context)
      throw new RpcHttpError(400, 'Unknown host Session operation.')
    }

    if (method === 'llmCall') {
      if (!this.hostModel) throw new Error('host.llm is not configured.')
      const {
        sessionId,
        projectId,
        provenanceContext: _provenanceContext,
        registeredInputFiles: _registeredInputFiles,
        ...input
      } = params
      if (
        typeof sessionId !== 'string' ||
        !sessionId ||
        typeof projectId !== 'string' ||
        !projectId
      ) {
        throw new RpcHttpError(403, 'host.llm trusted Session identity is incomplete.')
      }
      void _provenanceContext
      void _registeredInputFiles
      return this.hostModel.call(input as HostLlmCallInput, signal, { projectId, sessionId })
    }

    if (method === 'currentModelCall') {
      if (!this.hostModel) throw new Error('host.currentModel is not configured.')
      const sessionId = typeof params.sessionId === 'string' ? params.sessionId : ''
      if (!sessionId) {
        throw new RpcHttpError(403, 'host.currentModel trusted Session identity is incomplete.')
      }
      return this.hostModel.currentModel(sessionId)
    }

    if (method === 'listModelsCall') {
      if (!this.hostModel) throw new Error('host.listModels is not configured.')
      return this.hostModel.listModels()
    }

    if (method === 'viewImageCall') {
      if (!this.hostViewImage) throw new Error('host.viewImage is not configured.')
      const projectId = typeof params.projectId === 'string' ? params.projectId : ''
      const sessionId = typeof params.sessionId === 'string' ? params.sessionId : ''
      const executionCwd = typeof params.executionCwd === 'string' ? params.executionCwd : undefined
      const controlInvocationId =
        typeof params.controlInvocationId === 'string' ? params.controlInvocationId : ''
      if (!projectId || !sessionId || !controlInvocationId) {
        throw new RpcHttpError(403, 'host.viewImage trusted capability identity is incomplete.')
      }
      if (isRecord(params.source) && Object.hasOwn(params.source, 'path') && !executionCwd) {
        throw new RpcHttpError(403, 'host.viewImage requires a trusted execution workspace.')
      }
      const boundTurn = this.activeArtifactTurnBindings.get(sessionId)
      const producerScope =
        params.role !== 'delegate' &&
        boundTurn?.artifactRunId &&
        params.promptMessageId === boundTurn.provenanceContext.promptMessageId &&
        (!params.agentFrameId || params.agentFrameId === boundTurn.provenanceContext.agentFrameId)
          ? {
              ...boundTurn.provenanceContext,
              appSessionId: sessionId,
              artifactRunId: boundTurn.artifactRunId,
              assertActive: (): void => {
                signal.throwIfAborted()
                if (this.activeArtifactTurnBindings.get(sessionId) !== boundTurn)
                  throw new Error('Image inspection producer turn is no longer active.')
              }
            }
          : undefined
      return this.hostViewImage.stage(
        params.source,
        params.options,
        {
          producerScope,
          projectId,
          sessionId,
          agentFrameId: typeof params.agentFrameId === 'string' ? params.agentFrameId : undefined,
          attemptId: typeof params.attemptId === 'string' ? params.attemptId : undefined,
          role: params.role === 'delegate' ? 'delegate' : 'main',
          executionCwd,
          controlInvocationId,
          signal
        },
        undefined,
        (path) =>
          this.inputRegistry?.findRetainedInput?.(projectId, sessionId, path) ??
          Promise.resolve(undefined)
      )
    }

    if (method === 'resolveNotebookInput') {
      const sessionId = typeof params.sessionId === 'string' ? params.sessionId : ''
      const inputRunLeaseId =
        typeof params.inputRunLeaseId === 'string' ? params.inputRunLeaseId : ''
      const sourceKind = params.sourceKind
      const inputFileVersionId = params.inputFileVersionId
      if (
        !sessionId ||
        !inputRunLeaseId ||
        (sourceKind !== 'upload-version' && sourceKind !== 'artifact-version') ||
        typeof inputFileVersionId !== 'string'
      ) {
        throw new RpcHttpError(
          400,
          'Notebook input resolution requires sessionId, inputRunLeaseId, sourceKind and inputFileVersionId.'
        )
      }
      const leases = this.activeInputRunLeases.get(sessionId)
      if (!leases || leases.size === 0) {
        throw new RpcHttpError(403, 'Notebook input resolution requires an active run lease.')
      }
      const lease = [...leases].find(
        (candidate) => this.inputRunLeaseIds.get(candidate) === inputRunLeaseId
      )
      if (!lease) {
        throw new RpcHttpError(403, 'Notebook input resolution does not match an active run lease.')
      }
      const registered = lease
        .getRunInputFiles()
        .some(
          (input) =>
            input.sourceKind === sourceKind && input.inputFileVersionId === inputFileVersionId
        )
      if (!registered) {
        throw new RpcHttpError(
          403,
          `Notebook input is not registered for this run: ${inputFileVersionId}`
        )
      }
      return {
        path: await lease.resolve({ sourceKind, inputFileVersionId })
      }
    }

    if (method === 'listAuthorizedDirectories') {
      if (!this.authorizedDirectories)
        throw new Error('Authorized directory records are unavailable.')
      const sessionId = typeof params.sessionId === 'string' ? params.sessionId : ''
      if (!sessionId)
        throw new RpcHttpError(403, 'Authorized directories require a session-bound token.')
      return this.authorizedDirectories()
    }

    // mcpCall carries no runtime routing fields, so it bypasses assertSessionParams below. It does
    // forward the caller's session id (already alias-resolved above) as call context so a local tool
    // handler can attribute side effects to the session that invoked it.
    if (method === 'mcpCall') {
      if (!this.connectorService) throw new Error('Connector service is not configured.')
      if (typeof params.server !== 'string' || typeof params.method !== 'string') {
        throw new RpcHttpError(400, 'mcpCall requires string server and method names.')
      }
      const server = params.server
      const toolMethod = params.method
      const args = isRecord(params.args) ? params.args : {}
      const sessionId = typeof params.sessionId === 'string' ? params.sessionId : undefined
      const projectId = typeof params.projectId === 'string' ? params.projectId : undefined
      return this.connectorService.call(
        server,
        toolMethod,
        args,
        {
          sessionId,
          ...(projectId ? { projectId } : {}),
          origin: 'agent',
          ...(recordConnectorAttempt ? { recordConnectorAttempt } : {}),
          ...(sessionId && this.sessionSpecialists.get(sessionId)
            ? { specialistId: this.sessionSpecialists.get(sessionId) }
            : {})
        },
        signal
      )
    }

    // computeCall routes compute API operations to ComputeService. Ownership comes only from the
    // session-bound RPC capability; snake_case owner fields in the agent-controlled body are never
    // accepted as authority.
    if (method === 'computeCall') {
      if (!this.computeService) throw new Error('Compute service is not configured.')
      const op = typeof params.op === 'string' ? params.op : ''
      const sessionId = typeof params.sessionId === 'string' ? params.sessionId : ''
      const projectId = typeof params.projectId === 'string' ? params.projectId : ''
      const producerRunId =
        typeof params.producerRunId === 'string' && params.producerRunId
          ? params.producerRunId
          : undefined
      const context = { sessionId, projectId, producerRunId }
      if (op === 'call_command') {
        const providerId = typeof params.provider_id === 'string' ? params.provider_id : ''
        const cmd = typeof params.cmd === 'string' ? params.cmd : ''
        const intent = typeof params.intent === 'string' ? params.intent : ''
        const loginShell = typeof params.login_shell === 'boolean' ? params.login_shell : true
        const timeoutSeconds =
          typeof params.timeout_seconds === 'number' ? params.timeout_seconds : undefined
        try {
          return await this.computeService.callCommand(
            context,
            providerId,
            cmd,
            intent,
            loginShell,
            timeoutSeconds,
            signal
          )
        } catch (err) {
          // Re-throw compute call errors as structured error objects so the Python shim can
          // distinguish them from unexpected failures.
          if (err instanceof Error && 'computeCallError' in err) {
            throw new Error(
              JSON.stringify((err as Error & { computeCallError: unknown }).computeCallError)
            )
          }
          throw err
        }
      }

      // op='list' — returns all registered compute hosts for agent discovery (design.md §5).
      if (op === 'list') {
        return this.computeService.list(sessionId)
      }

      // Canonical Agent discovery is Session-scoped. Disabled hosts are absent, while the role on
      // each enabled host communicates execution targeting without exposing persistence fields.
      if (op === 'list_hosts') {
        return this.computeService.listHosts(sessionId)
      }

      // Compatibility names remain available but are projected through the same admission facade.
      if (op === 'list_registered') {
        return this.computeService.listRegistered(sessionId)
      }

      if (op === 'list_preferred') {
        return this.computeService.listPreferred(sessionId)
      }

      // op='details' — agent-facing read/append/replace for host knowledge docs (design.md §5).
      // All writes set author='agent' so the repository records detailsUpdatedBy correctly.
      if (op === 'details') {
        const providerId = typeof params.provider_id === 'string' ? params.provider_id : ''
        const mode = typeof params.mode === 'string' ? params.mode : 'read'
        if (mode === 'read') {
          const { probeResult, ...details } = await this.computeService.getDetails(
            sessionId,
            providerId
          )
          return { ...details, probe: computeProbeSnapshot(probeResult) }
        }
        if (mode === 'append') {
          const text = typeof params.text === 'string' ? params.text : ''
          await this.computeService.appendDetails(sessionId, providerId, {
            text,
            author: 'agent'
          })
          return { ok: true }
        }
        if (mode === 'replace') {
          const text = typeof params.text === 'string' ? params.text : ''
          const oldText = typeof params.old_text === 'string' ? params.old_text : ''
          await this.computeService.replaceDetails(sessionId, providerId, {
            text,
            oldText,
            author: 'agent'
          })
          return { ok: true }
        }
        throw new RpcHttpError(400, `Unknown details mode: ${mode}`)
      }

      // op='download' — agent-initiated file download to session-cache (design.md §5).
      // Approval gate fires inside ComputeService.download() before scp starts.
      if (op === 'download') {
        const providerId = typeof params.provider_id === 'string' ? params.provider_id : ''
        const remotePath = typeof params.remote_path === 'string' ? params.remote_path : ''
        return this.computeService.download(
          context,
          providerId,
          remotePath,
          {
            kind: 'session-cache'
          },
          signal
        )
      }

      // op='submit_job' — non-blocking job submission (design.md §3a).
      // Approval fires inside ComputeService.submitJob() before any DB write or SSH.
      if (op === 'submit_job') {
        const providerId = typeof params.provider_id === 'string' ? params.provider_id : ''
        const intent = typeof params.intent === 'string' ? params.intent : ''
        const command = typeof params.command === 'string' ? params.command : ''
        const invocationId = typeof params.invocation_id === 'string' ? params.invocation_id : ''
        const options = {
          environment: typeof params.environment === 'string' ? params.environment : undefined,
          resourceRequest: isRecord(params.resources)
            ? JSON.stringify(params.resources)
            : undefined,
          inputs: Array.isArray(params.inputs) ? (params.inputs as unknown[]) : undefined,
          outputManifest: Array.isArray(params.outputs)
            ? JSON.stringify(params.outputs)
            : undefined,
          harvestConfig: isRecord(params.harvest) ? JSON.stringify(params.harvest) : undefined,
          timeoutSeconds:
            typeof params.timeout_seconds === 'number' ? params.timeout_seconds : undefined,
          workspaceCwd: typeof params.workspace_cwd === 'string' ? params.workspace_cwd : undefined
        }
        try {
          if (!invocationId) {
            return await this.computeService.submitJob(
              context,
              providerId,
              intent,
              command,
              options,
              signal
            )
          }

          const sessionInvocations = this.computeSubmissionInvocations.get(sessionId) ?? new Map()
          const fingerprint = createHash('sha256')
            .update(JSON.stringify([providerId, intent, command, options]))
            .digest('hex')
          const existing = sessionInvocations.get(invocationId)
          if (existing) {
            if (existing.fingerprint !== fingerprint) {
              throw new RpcHttpError(
                409,
                'Compute submission identity conflicts with a different request. The identity is managed by the Host SDK; do not replace it or resubmit the same work. Application recovery is required.'
              )
            }
            return await existing.submission
          }

          const submission = this.computeService.submitJob(
            context,
            providerId,
            intent,
            command,
            options,
            signal
          )
          const invocation = { fingerprint, submission, completed: false }
          sessionInvocations.set(invocationId, invocation)
          this.computeSubmissionInvocations.set(sessionId, sessionInvocations)
          try {
            const result = await submission
            invocation.completed = true
            let completedCount = 0
            for (const cached of sessionInvocations.values()) {
              if (cached.completed) completedCount += 1
            }
            for (const [cachedInvocationId, cached] of sessionInvocations) {
              if (completedCount <= MAX_COMPLETED_COMPUTE_SUBMISSIONS_PER_SESSION) break
              if (!cached.completed) continue
              sessionInvocations.delete(cachedInvocationId)
              completedCount -= 1
            }
            return result
          } catch (error) {
            if (isCurrentInFlight(sessionInvocations.get(invocationId)?.submission, submission)) {
              sessionInvocations.delete(invocationId)
              if (
                sessionInvocations.size === 0 &&
                this.computeSubmissionInvocations.get(sessionId) === sessionInvocations
              ) {
                this.computeSubmissionInvocations.delete(sessionId)
              }
            }
            throw error
          }
        } catch (err) {
          // Re-throw compute call errors as structured error objects so the JS shim can parse them.
          if (err instanceof Error && 'computeCallError' in err) {
            throw new Error(
              JSON.stringify((err as Error & { computeCallError: unknown }).computeCallError)
            )
          }
          throw err
        }
      }

      // op='job_status' — non-blocking read from DB (no SSH) (design.md §3a).
      if (op === 'job_status') {
        const providerId = typeof params.provider_id === 'string' ? params.provider_id : ''
        const jobId = typeof params.job_id === 'string' ? params.job_id : ''
        return this.computeService.getJobStatus(context, providerId, jobId)
      }

      if (op === 'job_cancel') {
        const providerId = typeof params.provider_id === 'string' ? params.provider_id : ''
        const jobId = typeof params.job_id === 'string' ? params.job_id : ''
        return this.computeService.cancelJob(context, providerId, jobId)
      }

      // op='job_result' — full JobResult (spec §11.4, design §9). Non-blocking query: reads DB
      // row + scans the local harvest directory. No SSH, no harvest trigger (issue 04).
      if (op === 'job_result') {
        const providerId = typeof params.provider_id === 'string' ? params.provider_id : ''
        const jobId = typeof params.job_id === 'string' ? params.job_id : ''
        return this.computeService.getJobResult(context, providerId, jobId)
      }

      // op='list_compute' — returns session-enabled hosts (design.md §15.1, issue 06).
      // Differs from op='list' (all registered hosts): this returns only hosts the user enabled for
      // this conversation via the ComputeHostSelector. Session id comes from COMPUTE_SESSION_ID in
      // the repl spawn env (same passthrough used by submit_job / call_command).
      if (op === 'list_compute') {
        return this.computeService.listCompute(sessionId)
      }

      // op='set_concurrency_limit' — set session-level concurrency limit (Phase 3c, issue 05).
      // Limits the number of non-terminal jobs across all providers in this session. Jobs exceeding
      // the limit enter 'queued' state and auto-dispatch when slots free up.
      if (op === 'set_concurrency_limit') {
        const limit = typeof params.limit === 'number' ? params.limit : 0
        return this.computeService.setSessionConcurrencyLimit(sessionId, limit)
      }

      // op='concurrency_status' — query session concurrency status (Phase 3c, issue 05).
      // Returns session_limit (user-set or null), active_count (non-terminal jobs in session),
      // queued_count (queued jobs in session), and provider_ceilings (per-provider hard limits).
      if (op === 'concurrency_status') {
        return this.computeService.getSessionConcurrencyStatus(sessionId)
      }

      throw new RpcHttpError(400, `Unknown computeCall op: ${op}`)
    }

    // agentsCall: host.agents control-plane SDK (issue 02). Routes operations to the AgentsService
    // dispatcher.
    //
    // TRUSTED CONTROL IDENTITY: handleRequest authenticates a dedicated session-bound capability,
    // replaces request-body session/turn/control-generation/tool fields from that capability's active
    // executeControl binding, and rejects this method through the server master token. The fields
    // read below are therefore application-owned metadata rather than sandbox parameters.
    //
    // DISPATCH SEPARATION: this route owns ONLY auth + sandbox injection. It strips every reserved
    // routing/identity/switch key (AGENTS_RESERVED_PARAM_KEYS in src/shared/agents-contract.ts) and
    // forwards the op + sanitized params + trusted session to AgentsService.read() (which delegates
    // to the extensible dispatch()). Adding a new operation never touches this path — see
    // AgentsService.dispatch's extension-point comment.
    if (method === 'agentsCall') {
      if (!this.agentsService) throw new Error('Agents service is not configured.')
      const sessionId = typeof params.session_id === 'string' ? params.session_id : undefined
      const toolInvocationId =
        typeof params.control_invocation_id === 'string' ? params.control_invocation_id : undefined
      const resolvedSessionId = sessionId
        ? (this.sessionAliases.get(sessionId) ?? sessionId)
        : undefined
      const provenanceContext = resolvedSessionId
        ? this.activeArtifactTurnBindings.get(resolvedSessionId)?.provenanceContext
        : undefined
      const projectId = resolvedSessionId
        ? this.activeArtifactTurnBindings.get(resolvedSessionId)?.projectId
        : undefined
      const registeredInputs =
        provenanceContext && projectId && resolvedSessionId
          ? this.inputRegistry?.getTurnInputs({
              projectId,
              appSessionId: resolvedSessionId,
              promptMessageId: provenanceContext.promptMessageId
            })
          : undefined
      const turnId = typeof params.turn_id === 'string' ? params.turn_id : undefined
      const controlInvocationGeneration =
        typeof params.control_invocation_generation === 'number'
          ? params.control_invocation_generation
          : undefined
      const op = typeof params.op === 'string' ? params.op : ''
      const callerRole =
        params.caller_role === 'main'
          ? 'main'
          : params.caller_role === 'delegate'
            ? 'delegate'
            : undefined
      // Strip every reserved routing/identity/switch key before forwarding. The AgentsService and
      // its injected approval/switch seams only ever see the op + their own snake_case params; the
      // trusted session identity stays in the server context (NOT taken from the forwarded params).
      // Sandbox-supplied values for specialist_id, target_specialist_id, reconfigure, etc. are
      // provably ignored — note that session_id above is intentionally read from the request as the
      // trusted identity, not from the forwarded op-params.
      const strippedParams = stripAgentsReservedParams(params)
      const {
        provenanceContext: _provenanceContext,
        registeredInputFiles: _registeredInputFiles,
        inputRunLeaseId: _inputRunLeaseId,
        originating_user_message_id: _originatingUserMessageId,
        ...rest
      } = strippedParams
      void _provenanceContext
      void _registeredInputFiles
      void _inputRunLeaseId
      void _originatingUserMessageId
      return this.agentsService.read(
        { op, params: rest },
        turnId && controlInvocationGeneration !== undefined && toolInvocationId
          ? {
              sessionId: resolvedSessionId,
              callerRole,
              turnId,
              controlInvocationGeneration,
              toolInvocationId,
              ...(typeof params.originating_user_message_id === 'string'
                ? {
                    originatingTurnId: params.originating_user_message_id,
                    originatingUserMessageId: params.originating_user_message_id
                  }
                : {}),
              attachmentIds:
                registeredInputs
                  ?.filter((input) => input.sourceKind === 'upload-version')
                  .map((input) => input.sourceFileId) ?? [],
              artifactIds:
                registeredInputs
                  ?.filter((input) => input.sourceKind === 'artifact-version')
                  .map((input) => input.sourceFileId) ?? []
            }
          : { sessionId: resolvedSessionId, callerRole }
      )
    }

    if (method === 'hostSdkHelp') {
      const capabilities = params._hostCapabilityProjection
      if (!capabilities || typeof capabilities !== 'object' || Array.isArray(capabilities)) {
        throw new Error('Host capability projection is unavailable.')
      }
      return hostSdkHelp.query(params.query, {
        callerRole: params.caller_role === 'delegate' ? 'delegate' : 'main',
        delegationAllowed: params._delegationAllowed !== false,
        readPdfPageAvailable: params._readPdfPageAvailable === true,
        capabilities: capabilities as HostCapabilityProjection
      })
    }

    if (method === 'delegatedOutputCall') {
      if (!this.delegatedWorkService?.submitOutput) {
        throw new Error('host.submit_output is not configured.')
      }
      const projectId = typeof params.project_id === 'string' ? params.project_id : ''
      const sessionId = typeof params.session_id === 'string' ? params.session_id : ''
      const frameId = typeof params.frame_id === 'string' ? params.frame_id : ''
      const attemptId = typeof params.attempt_id === 'string' ? params.attempt_id : ''
      const originMessageId =
        typeof params.origin_message_id === 'string' ? params.origin_message_id : ''
      if (!projectId || !sessionId || !frameId || !attemptId || !originMessageId) {
        throw new RpcHttpError(403, 'host.submit_output capability identity is incomplete.')
      }
      return this.delegatedWorkService.submitOutput(
        {
          session: { projectId, sessionId },
          frameId,
          attemptId,
          role: 'delegate',
          originMessageId,
          toolInvocationId: 'delegated-output-capability'
        },
        params.value
      )
    }

    if (method === 'delegatedWorkCall') {
      if (!this.delegatedWorkService) throw new Error('Delegated Work service is not configured.')
      const projectId = typeof params.project_id === 'string' ? params.project_id : ''
      const sessionId = typeof params.session_id === 'string' ? params.session_id : ''
      const frameId = typeof params.frame_id === 'string' ? params.frame_id : ''
      const originMessageId =
        typeof params.origin_message_id === 'string' ? params.origin_message_id : ''
      const toolInvocationId =
        typeof params.tool_invocation_id === 'string' ? params.tool_invocation_id : ''
      const delegationCallId =
        typeof params.delegation_call_id === 'string' &&
        /^[1-9]\d{0,15}$/.test(params.delegation_call_id)
          ? params.delegation_call_id
          : undefined
      const role = params.caller_role === 'delegate' ? 'delegate' : 'main'
      const attemptId = typeof params.attempt_id === 'string' ? params.attempt_id : undefined
      if (!projectId || !sessionId || !frameId || !originMessageId || !toolInvocationId) {
        throw new RpcHttpError(403, 'delegated-work caller identity is incomplete.')
      }
      const parentSpecialistId = this.sessionSpecialists.get(sessionId)
      const caller: AuthenticatedDelegateCaller = {
        ...(typeof params.root_execution_id === 'string'
          ? { rootExecutionId: params.root_execution_id }
          : {}),
        permissionPrompts: params.permissionPrompts === 'none' ? 'none' : undefined,
        session: { projectId, sessionId },
        frameId,
        role,
        ...(parentSpecialistId ? { parentSpecialistId } : {}),
        ...(attemptId ? { attemptId } : {}),
        originMessageId,
        toolInvocationId: delegationCallId
          ? createNestedDelegateInvocationId(toolInvocationId, delegationCallId)
          : toolInvocationId
      }
      const intent = notebookExecutionIntent(params)
      if (intent) markNotebookExecutionIntent(caller, intent)
      if (params.operation === 'stop_children') {
        if (!this.delegatedWorkService.stopChildren) {
          throw new Error('host.stop_child is not configured.')
        }
        if (
          !Array.isArray(params.frame_ids) ||
          params.frame_ids.length === 0 ||
          params.frame_ids.some((candidate) => typeof candidate !== 'string' || !candidate.trim())
        ) {
          throw new RpcHttpError(400, 'host.stop_child requires one or more frame ids.')
        }
        return this.delegatedWorkService.stopChildren(caller, params.frame_ids as string[])
      }
      const op = params.op === undefined ? 'delegate' : params.op
      if (op === 'send_message') {
        if (!this.delegatedWorkService.sendMessage) {
          throw new Error('host.send_frame_message is unavailable.')
        }
        const target = typeof params.target === 'string' ? params.target : ''
        const message = typeof params.message === 'string' ? params.message : ''
        const rawOptions = params.options === undefined ? {} : params.options
        if (!rawOptions || typeof rawOptions !== 'object' || Array.isArray(rawOptions)) {
          throw new RpcHttpError(400, 'host.send_frame_message options must be an object.')
        }
        const messageOptions = rawOptions as Record<string, unknown>
        if (
          messageOptions.kind !== undefined &&
          messageOptions.kind !== 'info' &&
          messageOptions.kind !== 'question'
        )
          throw new RpcHttpError(400, 'host.send_frame_message kind must be info or question.')
        if (
          messageOptions.request_id !== undefined &&
          typeof messageOptions.request_id !== 'string'
        )
          throw new RpcHttpError(400, 'host.send_frame_message request_id must be a string.')
        if (
          messageOptions.reply_to_message_id !== undefined &&
          typeof messageOptions.reply_to_message_id !== 'string'
        )
          throw new RpcHttpError(
            400,
            'host.send_frame_message reply_to_message_id must be a string.'
          )
        if (!target || !message.trim()) {
          throw new RpcHttpError(
            400,
            'host.send_frame_message requires a target Frame and non-empty message.'
          )
        }
        return this.delegatedWorkService.sendMessage(caller, target, message, {
          ...(messageOptions.kind ? { kind: messageOptions.kind as 'info' | 'question' } : {}),
          ...(messageOptions.request_id ? { requestId: messageOptions.request_id as string } : {}),
          ...(messageOptions.reply_to_message_id
            ? { replyToMessageId: messageOptions.reply_to_message_id as string }
            : {})
        })
      }
      if (op === 'message_receipt') {
        if (!this.delegatedWorkService.messageReceipt)
          throw new Error('host.message_receipt is unavailable.')
        const selector = typeof params.selector === 'string' ? params.selector : ''
        const rawOptions = params.options === undefined ? {} : params.options
        if (!selector || !rawOptions || typeof rawOptions !== 'object' || Array.isArray(rawOptions))
          throw new RpcHttpError(
            400,
            'host.message_receipt requires a selector and options object.'
          )
        const timeout = (rawOptions as Record<string, unknown>).timeout_seconds
        return this.delegatedWorkService.messageReceipt(
          caller,
          selector,
          timeout === undefined ? {} : { timeoutSeconds: timeout as number }
        )
      }
      if (op === 'resolve_message') {
        if (!this.delegatedWorkService.resolveMessage)
          throw new Error('host.resolve_message is unavailable.')
        const messageId = typeof params.message_id === 'string' ? params.message_id : ''
        if (!messageId || params.action !== 'acknowledge_uncertain')
          throw new RpcHttpError(
            400,
            'host.resolve_message requires message_id and acknowledge_uncertain.'
          )
        return this.delegatedWorkService.resolveMessage(caller, messageId, {
          action: 'acknowledge_uncertain'
        })
      }
      if (op === 'children' || op === 'collect') {
        if (op === 'collect') {
          if (!this.delegatedWorkService.collect) {
            throw new Error('host.collect is not configured.')
          }
          const call = parseRpcParams(() =>
            parseCollectRpcCall({
              selectors: params.selectors ?? params.frame_ids,
              options: params.options
            })
          )
          return this.delegatedWorkService.collect(caller, call.selectors, call.options)
        }
        if (
          params.frame_ids !== undefined &&
          (!Array.isArray(params.frame_ids) ||
            params.frame_ids.some((id) => typeof id !== 'string'))
        ) {
          throw new RpcHttpError(400, `host.${op} frame_ids must be an array of strings.`)
        }
        const frameIds = params.frame_ids as readonly string[] | undefined
        if (op === 'children') {
          if (!this.delegatedWorkService.children) {
            throw new Error('host.children is not configured.')
          }
          return this.delegatedWorkService.children(caller, frameIds)
        }
      }
      if (op !== 'delegate') throw new RpcHttpError(400, 'Delegated Work operation is invalid.')
      const call = parseRpcParams(() => parseDelegateRpcCall(params))
      const request = await this.canonicalizeDelegationInputs(call.request, caller)
      return this.delegatedWorkService.delegate(caller, request, call.options)
    }

    // skillsCall: native host.skills lifecycle. Authentication and session ownership are identical
    // to host.agents, but operation semantics live entirely in HostSkillsService. Reserved routing
    // fields are stripped before dispatch so delete approval can only target the server-bound Session.
    if (method === 'skillsCall') {
      if (!this.skillsService) throw new Error('Skills service is not configured.')
      const sessionId = typeof params.sessionId === 'string' ? params.sessionId : undefined
      const op = typeof params.op === 'string' ? params.op : ''
      return this.skillsService.dispatch(
        { op, params: stripAgentsReservedParams(params) },
        { sessionId }
      )
    }

    // Notebook execution requests reaching this server originate from the authenticated Agent bridge.
    // `source` controls policy admission and is therefore host-owned authority, not caller metadata.
    // Keep accepting the field on the wire for compatibility, but canonicalize every execution entry
    // point so an Agent cannot claim `user` and bypass Agent-only Runtime creation policy.
    const { historicalInputCandidates: _untrustedHistoricalInputs, ...safeParams } = params
    void _untrustedHistoricalInputs
    let trustedParams =
      method === 'beginCodeCell' || method === 'runCell' || method === 'execute'
        ? { ...safeParams, source: 'agent' }
        : method === 'bindRuntime'
          ? params // Host admission is tied to this authenticated request object.
          : safeParams
    if (method === 'execute' && typeof params.sessionId === 'string') {
      const specialistId = this.sessionSpecialists.get(params.sessionId)
      if (specialistId) {
        const allowedSkillIds = this.resolveSpecialistSkillIds
          ? await this.resolveSpecialistSkillIds(specialistId).catch(() => [])
          : []
        trustedParams = {
          ...trustedParams,
          registeredHelperSkillIds: [...allowedSkillIds]
        }
      }
    }
    const handler = parseRpcParams(() =>
      resolveNotebookLocalRpcHandler(this.service, method, trustedParams, resolveSessionEnv)
    )

    const projectId =
      typeof params.sessionId === 'string'
        ? this.activeArtifactTurnBindings.get(params.sessionId)?.projectId
        : undefined
    const provenanceContext = params.provenanceContext
    const opensInputRun = opensNotebookInputRun(method)
    if (
      opensInputRun &&
      projectId &&
      isRecord(provenanceContext) &&
      typeof provenanceContext.promptMessageId === 'string' &&
      this.inputRegistry?.openRun
    ) {
      const sessionId = params.sessionId as string
      const boundTurn = this.activeArtifactTurnBindings.get(sessionId)
      const producerScope =
        boundTurn?.artifactRunId &&
        [
          'rootFrameId',
          'agentFrameId',
          'messageBranchId',
          'runtimeSegmentId',
          'promptMessageId'
        ].every(
          (key) =>
            provenanceContext[key] ===
            boundTurn.provenanceContext[key as keyof NotebookRunProvenanceContext]
        )
          ? {
              ...boundTurn.provenanceContext,
              appSessionId: sessionId,
              artifactRunId: boundTurn.artifactRunId,
              assertActive: (): void => {
                signal?.throwIfAborted()
                if (this.activeArtifactTurnBindings.get(sessionId) !== boundTurn)
                  throw new Error('Notebook producer input turn is no longer active.')
              }
            }
          : undefined
      const lease = await this.inputRegistry.openRun({
        projectId,
        appSessionId: sessionId,
        ...(producerScope ? { producerScope } : {}),
        promptMessageId: provenanceContext.promptMessageId,
        ...(method === 'execute' && Array.isArray(params.artifactVersionInputs)
          ? { artifactVersionInputs: params.artifactVersionInputs as string[] }
          : {})
      })
      const leases = this.activeInputRunLeases.get(sessionId) ?? new Set<NotebookInputRunLease>()
      const inputRunLeaseId = randomUUID()
      leases.add(lease)
      this.inputRunLeaseIds.set(lease, inputRunLeaseId)
      this.activeInputRunLeases.set(sessionId, leases)
      let retainedForBackgroundRun = false
      const closeLease = async (): Promise<void> => {
        await lease.close()
        leases.delete(lease)
        this.inputRunLeaseIds.delete(lease)
        if (leases.size === 0) this.activeInputRunLeases.delete(sessionId)
      }
      try {
        const result = await handler(
          {
            ...trustedParams,
            registeredInputFiles: lease.getRunInputFiles(),
            historicalInputCandidates: lease.getHistoricalCandidates?.() ?? [],
            inputRunLeaseId
          },
          signal,
          onExecutionSettled
        )
        const backgroundRunId =
          (method === 'execute' || method === 'executeControl' || method === 'executeShell') &&
          params.background === true &&
          isRecord(result)
            ? result.runId
            : undefined
        if (typeof backgroundRunId === 'string') {
          retainedForBackgroundRun = true
          void this.service.waitForBackgroundRun(backgroundRunId).then(closeLease, closeLease)
        }
        return result
      } finally {
        if (!retainedForBackgroundRun) await closeLease()
      }
    }

    if (
      method === 'execute' &&
      Array.isArray(params.artifactVersionInputs) &&
      params.artifactVersionInputs.length > 0
    ) {
      throw new Error(
        'artifactVersionInputs requires an active Artifact provenance context and input registry.'
      )
    }

    return handler(trustedParams, signal, onExecutionSettled)
  }

  // Rewrites the temporary notebook session id to the final ACP session id when needed.
  private resolveSessionAlias(params: Record<string, unknown>): Record<string, unknown> {
    const sessionId = params.sessionId

    if (typeof sessionId !== 'string') {
      return params
    }

    const resolvedSessionId = this.sessionAliases.get(sessionId) ?? sessionId
    const activeTurn = this.activeArtifactTurnBindings.get(resolvedSessionId)
    const provenanceContext = activeTurn?.provenanceContext
    const projectId = activeTurn?.projectId
    const registeredInputFiles =
      provenanceContext && projectId
        ? this.inputRegistry?.getTurnInputs({
            projectId,
            appSessionId: resolvedSessionId,
            promptMessageId: provenanceContext.promptMessageId
          })
        : undefined

    return {
      ...params,
      sessionId: resolvedSessionId,
      ...(provenanceContext ? { provenanceContext } : {}),
      ...(registeredInputFiles ? { registeredInputFiles } : {})
    }
  }
}

export { NotebookLocalRpcServer }
export type {
  DelegatedNotebookConnection,
  DelegatedNotebookConnectionRequest,
  NotebookLocalRpcServerOptions
}
