type BootstrapApiProviderDraft = {
  framework: AgentFramework
  model: string
  name?: string
} & (
  | { providerType: 'official'; vendorId: string; region?: string }
  | { providerType: 'custom'; baseUrl: string; protocol: ProviderProtocol }
)

export type BootstrapRequest =
  | { action: 'status' | 'runtime' | 'codex-prepare' | 'codex-complete' }
  | { action: 'agent-runtime' | 'kilo-free'; framework: AgentFramework }
  | { action: 'provider-options'; framework?: AgentFramework }
  | {
      action: 'provider-import-subscription'
      framework: 'codex' | 'claude-code' | 'codebuddy'
      model: string
      site?: 'internal' | 'external'
    }
  | (BootstrapApiProviderDraft & { action: 'provider-credential-target'; providerId: string })
  | (BootstrapApiProviderDraft & {
      action: 'provider-save'
      credentialRef?: string
      providerId?: string
      expectedProtocol?: ProviderProtocol
      expectedEndpoint?: string
      // SDK transport to the authenticated local service, not a CLI/MCP tool parameter.
      key?: string
    })
  | {
      action: 'provider-activate'
      framework: AgentFramework
      providerId: string
      model: string
      expectedActiveProviderId: string | null
      expectedActiveModel: string | null
    }
  | { action: 'provider'; key: string; model: string }
  | { action: 'openalex'; key: string }

export type ProviderProtocol = 'messages' | 'chat-completions' | 'responses'
export type BootstrapProviderModelOption = {
  id: string
  compatible: boolean
  apiEndpoints: ProviderProtocol[]
  credentialRequired: boolean
}
export type BootstrapProviderOptions = {
  framework: AgentFramework
  selectedFramework: AgentFramework | null
  active: { providerId: string | null; model: string | null }
  providers: {
    id: string
    name: string
    type: string
    models: BootstrapProviderModelOption[]
    lastValidated?: { model: string; protocol: ProviderProtocol }
    authentication: 'api' | 'user-sign-in' | 'app-managed'
  }[]
  official: {
    vendorId: string
    name: string
    region?: string
    regionLabel?: string
    models: BootstrapProviderModelOption[]
  }[]
  customProtocols: ProviderProtocol[]
  credentialRefs: { id: string; displayName: string }[]
}
export type BootstrapProviderSetup = {
  providerId: string
  framework: AgentFramework
  model: string
  saved: true
  validation: 'passed'
  active: boolean
}
export type BootstrapResult =
  | {
      ok: true
      providerId?: string
      selectedFramework?: AgentFramework | null
      keylessKiloAvailable?: boolean
      providerOptions?: BootstrapProviderOptions
      providerSetup?: BootstrapProviderSetup
      providerCredentialTarget?: { protocol: ProviderProtocol; endpoint: string }
      next?: { runtime?: string[]; provider?: string[] }
    }
  | {
      ok: false
      code:
        | 'invalid_request'
        | 'configuration_conflict'
        | 'runtime_unavailable'
        | 'credential_invalid'
        | 'provider_credential_missing'
        | 'provider_validation_failed'
        | 'bootstrap_failed'
      category?: 'ok' | 'auth' | Exclude<ProviderReadinessReason, 'credential_invalid'>
    }

// Keep these standalone published types aligned with the safe Settings contracts.
// cli/connector-contract.test.ts verifies complete request and response equivalence.
export type ToolPermission = 'allow' | 'ask' | 'block'

export type ConnectorToolView = {
  id: string // "<connector>/<method>"
  method: string
  description: string
  permission: ToolPermission
}

export type ConnectorGroup = 'featured' | 'directory'

export type ConnectorView = {
  id: string
  // Immutable invocation/export name. Bundled Connectors currently use the same value as id.
  name: string
  displayName: string
  description: string
  sources: string[]
  requiresNcbi: boolean
  enabled: boolean // !disabledConnectorIds.includes(id)
  autoAllow: boolean // autoAllowIds.includes(id) — "Skip approvals"
  group: ConnectorGroup
}

export type ConnectorDetailView = ConnectorView & {
  useWhen: string
  termsUrl?: string
  tools: ConnectorToolView[]
}

export type NcbiCredentialsView = { contactEmail?: string; hasApiKey: boolean }

export type OpenAlexCredentialView = { hasApiKey: boolean }

export type CustomServerTransport = 'stdio' | 'streamable_http' | 'sse'

export type CustomServerView = {
  id: string
  // Immutable agent-facing name used by host.mcp, Specialists, and generated MCP skills.
  name: string
  // User-facing label; spaces, punctuation, and duplicates are allowed.
  displayName: string
  description?: string
  transport: CustomServerTransport
  enabled: boolean
  // Physical availability is independent of Main's enabled toggle. An invalid persisted server may
  // remain visible to a Specialist but can never be selected or dispatched.
  availability?: 'unavailable' | 'unauthenticated' | 'credential_unavailable'
  // Background discovery is transient and does not make the Connector unavailable by itself.
  checking?: boolean
  // Display-only config summary. Environment/header names are safe to show; values stay write-only.
  command?: string
  args?: string[]
  url?: string
  hasHeaders?: boolean
  headerNames?: string[]
  hasEnv?: boolean
  environmentNames?: string[]
  // Opaque device credential reference used to preselect a shared OAuth credential in Configure.
  oauthCredentialId?: string
  oauth?: {
    clientMetadataUrl?: string
    authorizationServerUrl?: string
    scopes?: string[]
    clientId?: string
    redirectUri?: string
    hasTokens: boolean
    // Optional for compatibility with snapshots from an older main process during development.
    hasClientSecret?: boolean
    sharedCredential?: boolean
  }
}

export type ConnectorsSnapshot = {
  connectors: ConnectorView[]
  customServers: CustomServerView[]
  // Derived Agent Skill documents can fail independently after durable Connector settings save.
  skillProjectionStatus?: 'degraded'
  // Local IDs reserved until interrupted custom Connector deletion cleanup completes.
  reservedCustomServerIds?: string[]
  ncbi: NcbiCredentialsView
  // Optional only for compatibility with an older main process during local development.
  openAlex?: OpenAlexCredentialView
  // Retained for clients compiled against older snapshots; the current main process no longer
  // projects or mutates this retired credential.
}

export type DeviceCredentialKind = 'api_key' | 'token' | 'oauth'

export type DeviceOAuthTransport = Extract<CustomServerTransport, 'streamable_http' | 'sse'>

export type DeviceOAuthRegistration = {
  clientMetadataUrl?: string
  authorizationServerUrl?: string
  scopes?: string[]
  clientId?: string
  redirectUri?: string
}

export type DeviceCredentialView = {
  id: string
  displayName: string
  kind: DeviceCredentialKind
  status: 'stored' | 'connected' | 'disconnected'
  needsSecret: boolean
  resourceUri?: string
  transport?: DeviceOAuthTransport
  oauth?: DeviceOAuthRegistration
  hasClientSecret?: boolean
  // Derived separately from unreadable OAuth login state; never persisted.
  needsClientSecret?: boolean
  consumerCount: number
  consumerNames: string[]
  createdAt: number
  updatedAt: number
}

export type DeviceCredentialsSnapshot = { credentials: DeviceCredentialView[] }

export type CreateDeviceCredentialResult = {
  // Missing when creation committed but the full consumer projection could not be read.
  credentials?: DeviceCredentialView[]
  createdCredential: DeviceCredentialView
}

export type CreateDeviceCredentialRequest =
  | { displayName: string; kind: 'api_key' | 'token'; secret: string }
  | {
      displayName: string
      kind: 'oauth'
      resourceUri: string
      transport: DeviceOAuthTransport
      oauth: DeviceOAuthRegistration & {
        clientSecret?: string
      }
    }

export type UpdateDeviceCredentialRequest = {
  id: string
  displayName?: string
  secret?: string
}

export type AddCustomServerRequest = {
  // Optional immutable local ID. Omission lets main infer one from `name` and fall back to a UUID.
  id?: string
  name: string
  displayName: string
  description?: string
  transport: CustomServerTransport
  command?: string
  args?: string[]
  envCredentialIds?: Record<string, string>
  url?: string
  headerCredentialIds?: Record<string, string>
  oauthCredentialId?: string
  // Non-secret registration requirements checked against a selected shared OAuth credential.
  // They are validation input only and are not persisted on the Connector.
  oauthRequirements?: DeviceOAuthRegistration
  // Request-only marker from an imported template. Main validates the selected shared credential;
  // the marker is never persisted on the Connector.
  requiresOAuthClientSecret?: boolean
}

export type UpdateCustomServerRequest = {
  id: string
  displayName?: string
  description?: string
  transport: CustomServerTransport
  command?: string
  // Omitted keeps saved args while staying on stdio; [] explicitly clears them.
  args?: string[]
  env?: Record<string, string>
  envCredentialIds?: Record<string, string>
  url?: string
  headers?: Record<string, string>
  headerCredentialIds?: Record<string, string>
  // Omitted retains the current shared OAuth binding; a value selects or replaces it.
  oauthCredentialId?: string
  oauth?: {
    clientMetadataUrl?: string
    authorizationServerUrl?: string
    scopes?: string[]
    clientId?: string
    redirectUri?: string
    // Omitted keeps the stored secret; null explicitly removes it.
    clientSecret?: string | null
  } | null
}

export type ConnectorTransport = CustomServerTransport
export type ConnectorConfiguration = Omit<UpdateCustomServerRequest, 'id'>
export type ConnectorTestResult = { success: boolean; toolCount?: number; message: string }
export type CredentialInput = CreateDeviceCredentialRequest
export type CredentialView = DeviceCredentialView
export type CredentialsSnapshot = DeviceCredentialsSnapshot

export type PermissionProfile = 'ask' | 'auto' | 'full'
export type DelegationPolicy = 'allow' | 'deny'
export type TurnIntent = 'plan-first'
export type ReasoningEffort =
  | 'default'
  | 'low'
  | 'medium'
  | 'high'
  | 'xhigh'
  | 'max'
  | `model:${'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'ultra'}`
export type AgentFramework =
  'open-science-agent' | 'claude-code' | 'opencode' | 'codex' | 'codebuddy' | 'pi'
export type ReadinessStatus = 'ready' | 'missing' | 'not_ready'
export type ProviderReadinessReason =
  | 'credential_invalid'
  | 'network'
  | 'model-not-found'
  | 'bad-url'
  | 'timeout'
  | 'incompatible'
  | 'server-error'
  | 'unknown'
export type NotebookReadinessCheck = {
  status: 'ready' | 'blocked' | 'checking' | 'unconfirmed'
  reason?: string
}
export type NotebookReadinessPhase = {
  outcome: 'completed' | 'timed_out' | 'invocation_failed'
  durationMs: number
}
export type NotebookReadiness = {
  platform: string
  executionMode?: 'standard' | 'protected'
  environment: NotebookReadinessCheck & {
    pythonReady?: boolean
    rReady?: boolean
    python?: NotebookReadinessCheck
    r?: NotebookReadinessCheck
  }
  dependencies: NotebookReadinessCheck
  sandbox: NotebookReadinessCheck & { diagnostics?: readonly string[] }
  memoryPolicy: NotebookReadinessCheck & { source?: string; executionScope?: string }
  phaseDiagnostics?: {
    hostStatus: NotebookReadinessPhase
    networkFence: NotebookReadinessPhase
    runtimePreparation: NotebookReadinessPhase
  }
}
export type NotebookProtectionOperation = {
  operationId: string
  status: 'preparing' | 'completed' | 'cancelled' | 'failed' | 'unconfirmed'
}
export type NotebookEnvironmentOperationTarget = {
  language: 'python' | 'r'
  operationId: string
}

export type NotebookRuntimeSelection = {
  language: 'python' | 'r'
  runtimeId: string
}

export type NotebookRuntime = NotebookRuntimeSelection & {
  source: 'managed' | 'external'
  provenance: 'app-managed' | 'agent-created' | 'user-own'
  interpreterPath: string
  label: string
  version?: string
  runnable: boolean
  enabled: boolean
  detail?: string
}

export type NotebookEnvironmentOperationRequest = NotebookEnvironmentOperationTarget & {
  action: 'prepare' | 'repair'
}

export type NotebookEnvironmentOperation = NotebookEnvironmentOperationTarget & {
  action?: NotebookEnvironmentOperationRequest['action']
  status: 'preparing' | 'completed' | 'failed' | 'cancelled' | 'unconfirmed'
  progress?: { phase: string; fraction: number }
  cancelRequested?: boolean
  reason?: 'notebook_setup_failed' | 'notebook_environment_recovery_required'
}

export type NotebookExecutionReceipt = {
  runId: string
  executionType: 'python-notebook-run' | 'r-notebook-run'
  projectId: string
  sessionId: string
  status: 'queued' | 'running' | 'completed' | 'failed' | 'timeout' | 'interrupted' | 'cancelled'
  acceptedAt: number
  lifecycleScope: 'app-process'
  submissionIdentity: string
}

export type NotebookRunResult = {
  receipt: NotebookExecutionReceipt
  run: Record<string, unknown>
  followUpDelivery?: 'pending' | 'suppressed' | 'committed'
}

export type DirectNotebookExecutionStatus = {
  requestId: string
  status: 'starting' | 'waiting_for_user' | 'failed' | 'unconfirmed'
  interactionId?: string
  code?: 'notebook_review_declined' | 'notebook_execution_admission_failed'
  reasonCode?: 'notebook_runtime_selection_required'
  next?: { action: 'list_notebook_runtimes'; arguments: { language: 'python' | 'r' } }
}

export type DoctorReport = {
  ready: boolean
  checks: {
    daemon: { status: 'ready' }
    runtime: {
      status: ReadinessStatus
      framework: AgentFramework
      selectedFramework?: AgentFramework | null
    }
    provider: (
      { status: 'ready' | 'missing' } | { status: 'not_ready'; reason?: ProviderReadinessReason }
    ) & { keylessKiloAvailable?: boolean }
    skills: { status: 'ready'; enabled: string[] }
    notebook?: NotebookReadiness
  }
  next: Array<{
    code: 'runtime_missing' | 'runtime_not_ready' | 'provider_missing' | 'provider_not_ready'
    argv?: readonly string[]
  }>
}
export type AgentRuntime = {
  framework: AgentFramework
  status: ReadinessStatus
  version?: string
  source?: 'managed' | 'external'
}
export type AgentConfiguration = {
  providerId: string
  model?: string
  reasoningEffort: ReasoningEffort
}
export type RunRequest = {
  project: string
  prompt: string
  cwd?: string
  sessionId?: string
  notebookRuntime?: NotebookRuntimeSelection
  /** Exact same-Project uploaded file version IDs to attach to this research turn. */
  uploadVersionIds?: string[]
  permissionProfile?: PermissionProfile
  skillIds?: string[]
  turnIntent?: TurnIntent
  /** Deny unresolved human interactions without changing the authorization profile. */
  permissionPrompts?: 'none'
  /** Defaults to relay. Use delegate only after the user delegates routine decisions. */
  interactionMode?: TaskInteractionMode
  /** Export Open-Science Agent traces; requires a durable local submission. */
  otelTraces?: true
  autoReviewEnabled?: boolean
  specialist?: string
  delegationPolicy?: DelegationPolicy
  agentConfiguration?: Partial<AgentConfiguration> & { model?: string | null }
  memoryEnabled?: boolean
  computeHostIds?: string[]
  enabledComputeHostIds?: string[]
}
export type ComputeHosts = { enabled: string[]; selected: string[] }
export type ProjectSessionDefaults = {
  agentConfiguration?: AgentConfiguration
  permissionProfile?: PermissionProfile
  autoReviewEnabled?: boolean
  memoryEnabled?: boolean
  delegationPolicy?: DelegationPolicy
  specialistId?: string
  computeHosts?: ComputeHosts
}
export type ProjectSessionDefaultsPatch = {
  agentConfiguration?: {
    providerId?: string
    model?: string | null
    reasoningEffort?: ReasoningEffort
  } | null
  permissionProfile?: PermissionProfile | null
  autoReviewEnabled?: boolean | null
  memoryEnabled?: boolean | null
  delegationPolicy?: DelegationPolicy | null
  specialistId?: string | null
  computeHosts?: ComputeHosts | null
}
export type ModelRouting =
  | { mode: 'inherit' }
  | {
      mode: 'fixed'
      providerId: string
      model: string
      reasoningEffort: ReasoningEffort
    }
export type RequestOptions = {
  /** Use durable admission for startRun. Requires a compatible server. */
  requestId?: string
  idempotencyKey?: string
  /** Aborts this request, not work already accepted by the service. */
  signal?: AbortSignal
  /** Per-request deadline in milliseconds, including response-body consumption. */
  timeoutMs?: number
}
export type NotebookContinuation = {
  runId: string
  branchId: string
  refusalId: string
  source: 'user_relay'
}
export type NotebookContinuationRequest = NotebookContinuation & { prompt: string }
export type Submission = {
  requestId: string
  status: 'pending' | 'accepted' | 'failed' | 'interrupted'
  createdAt: number
  runId?: string
  notebookContinuation?: NotebookContinuation
  error?: { code: string; message: string }
}
export type RunStatus = 'running' | 'completed' | 'failed' | 'cancelled'
export type RunFailureCode = 'process_restarted'
export type NotebookExecution = {
  status: 'unconfirmed' | 'preparing' | 'running' | 'completed' | 'failed' | 'waiting_for_user'
  projectId: string
  sessionId: string
  notebookRunId?: string
  promptMessageId?: string
  messageBranchId?: string
  language?: 'python' | 'r'
  runtimeId?: string
  runtimeSource?: 'managed' | 'external'
  kernelDispatched?: boolean
  reasonCode?: string
  refusalId?: string
  refusalReason?: string
  continuedFromRefusalId?: string
  owner?: 'user' | 'agent'
  requiresUser?: true
  retryable?: false
  next?: {
    action:
      | 'continue_notebook'
      | 'continue_notebook_in_app'
      | 'respond_permission'
      | 'review_notebook_code_in_app'
      | 'review_notebook_runtime_in_app'
    message: string
  }
}
export type RunProgressPhase =
  | 'accepted'
  | 'session-ready'
  | 'prompt-dispatched'
  | 'provider-accepted'
  | 'first-visible-output'
  | 'completed'
  | 'failed'
  | 'cancelled'

export type RunProgress = {
  runId: string
  sessionId: string
  projectId: string
  phase: RunProgressPhase
  timestamp: number
  elapsedMs: number
  heartbeat: boolean
}

export type TaskEventIdentity = {
  sequence: number
  runId: string
  sessionId: string
  projectId: string
}

export type TaskEvent =
  | (TaskEventIdentity & { type: 'run.progress'; data: RunProgress })
  | (TaskEventIdentity & { type: 'run.event' | 'permission.requested'; data: unknown })
  | {
      type: 'stream.resync-required'
      data: {
        protocolVersion: 1
        streamId: string
        latestSequence: number
        reason: 'stream-changed' | 'cursor-expired'
      }
    }

export type Project = {
  id: string
  name: string
  description: string
  hasAgentContext: boolean
  isExample: boolean
  archivedAt?: number
  archiveRevision?: number
  createdAt: number
  updatedAt: number
}

export type ProjectFileSource = 'artifact' | 'upload'
export type ProjectFileItem = {
  id: string
  source: ProjectFileSource
  sourceFileId: string
  sourceVersionId: string
  checksum?: string
  projectId: string
  sessionId: string
  name: string
  path: string
  mimeType?: string
  size: number
  sortAtMs: number
}
export type ProjectFilesPage = {
  items: ProjectFileItem[]
  nextCursor?: string
  totalCount: number
}
export type ReadProjectFileResult = {
  projectId: string
  source: ProjectFileSource
  sourceFileId: string
  sourceVersionId: string
  name: string
  mimeType?: string
  sizeBytes: number
  checksum: string
  offset: number
  returnedBytes: number
  truncated: boolean
  nextOffset?: number
  encoding: 'utf8' | 'base64'
  content: string
}

export type PlanLifecycle =
  'awaiting_approval' | 'approved' | 'in_progress' | 'blocked' | 'completed' | 'rejected'

export type SessionPlan = {
  branchId?: string
  artifactId: string
  artifactVersionId: string
  artifactChecksum: string
  originatingPromptMessageId?: string
  materializedAt?: number
  revision: number
  approval: 'pending' | 'approved' | 'rejected'
  lifecycle: PlanLifecycle
  document: unknown
  stepStatuses: Record<string, unknown>
  stepStates: Record<string, unknown>
  counts: {
    phases: number
    delegations: number
    steps: number
    completed: number
    inProgress: number
  }
}

export type TaskInteractionScope = { runId: string } | { projectId: string; sessionId: string }
export type TaskInteractionMode = 'relay' | 'delegate'
export type NotebookReviewLanguage = 'python' | 'r' | 'repl' | 'bash'
export type TaskInteractionPolicy = { mode: TaskInteractionMode; revision: number }
export type TaskInteractionDecision =
  | { source: 'user_relay'; expectedModeRevision?: never }
  | { source: 'delegated_agent'; expectedModeRevision: number }
export type TaskDelegatedInteraction = {
  frameId: string
  attemptId: string
  branchId: string
  attemptStatus: 'running' | 'completed' | 'cancelled' | 'error'
  continuation?: {
    attemptId: string
    status: TaskDelegatedInteraction['attemptStatus'] | 'unconfirmed'
  }
}
export type TaskInteractionReference = {
  id: string
  kind: string
  state: 'pending' | 'responded' | 'expired' | 'unconfirmed'
  projectId: string
  sessionId: string
  runId?: string
  promptMessageId?: string
  branchId?: string
  revision: number
  interactionPolicy?: TaskInteractionPolicy
  delegated?: TaskDelegatedInteraction
  notebookReview?: { kind: 'runtime' | 'code'; language: NotebookReviewLanguage }
  owner: 'user' | 'agent' | 'service'
  responseCapability?: string
  actions: readonly string[]
  next?: string
}
export type PlanInteraction = TaskInteractionReference & {
  kind: 'plan'
  plan?: SessionPlan
  response?: {
    source: 'user_relay' | 'delegated_agent'
    action: 'approved' | 'rejected' | 'revise'
    reviewedRevision: number
    continuation: {
      id: string
      promptMessageId: string
      status: 'queued' | 'accepted' | 'interrupted' | 'unconfirmed'
      taskRunStatus: 'tracked' | 'pending' | 'unconfirmed'
      requestId?: string
      runId?: string
    }
  }
}
export type PermissionInteraction = TaskInteractionReference & {
  kind: 'permission'
  recovery?: 'original_run' | 'new_continuation'
  request?: {
    title: string
    toolCallId: string
    tool?: string
    input?: unknown
    options: readonly { optionId: string; name: string; kind: string; scope?: 'once' }[]
  }
  response?: {
    source: TaskInteractionDecision['source']
    optionId: string
    status: 'released' | 'unconfirmed'
    continuation?: {
      id: string
      taskRunStatus: 'tracked' | 'pending' | 'unconfirmed'
      requestId?: string
      runId?: string
    }
  }
}
export type QuestionAnswer =
  | { fieldId: string; status: 'skipped' }
  | { fieldId: string; status?: 'answered'; value: string | number | boolean | string[] }
export type QuestionResponse = {
  expectedRevision: number
  expectedBranchId: string
  source: 'user_relay' | 'known_context'
} & ({ action: 'accept'; answers?: QuestionAnswer[] } | { action: 'decline'; answers?: never })
export type QuestionInteraction = TaskInteractionReference & {
  kind: 'question'
  question?: {
    message: string
    fields: {
      id: string
      label: string
      description?: string
      kind: 'text' | 'single-select' | 'multi-select' | 'number' | 'integer' | 'boolean'
      required?: boolean
      options?: {
        label: string
        value: string
        description?: string
        pros?: string
        cons?: string
      }[]
      minLength?: number
      maxLength?: number
      minimum?: number
      maximum?: number
      minItems?: number
      maxItems?: number
      format?: 'email' | 'uri' | 'date' | 'date-time'
      defaultValue?: string | number | boolean | string[]
    }[]
    skipFieldIds: string[]
  }
  response?: {
    source: QuestionResponse['source']
    action: QuestionResponse['action']
    reviewedRevision: number
    continuation?: {
      id: string
      requestId?: string
      runId?: string
      status: 'unconfirmed' | 'pending' | 'accepted' | 'failed' | 'interrupted'
    }
  }
}
export type NotebookStopInteraction = TaskInteractionReference & {
  kind: 'notebook-continuation'
  refusalId: string
  reason?: string
}
export type NotebookRunOutputSelection =
  | { field: 'script' | 'stdout' | 'stderr' | 'traceback' }
  | { field: 'output'; outputIndex: number; mimeType?: string }
export type NotebookRunOutputPage = {
  projectId: string
  sessionId: string
  branchId: string
  runId: string
  selection: NotebookRunOutputSelection
  encoding: 'text' | 'json' | 'base64'
  offset: number
  totalCharacters: number
  content: string
  nextOffset?: number
  truncated?: boolean
}
export type TaskInteraction =
  PlanInteraction | PermissionInteraction | QuestionInteraction | NotebookStopInteraction
export type RunAttention =
  | { kind: 'plan-approval'; plan: SessionPlan }
  | { kind: 'interactions'; interactions: TaskInteractionReference[] }

export type PlanResponse = { interaction: PlanInteraction; changed: boolean }

export type Run = {
  requestId?: string
  /** Original Task Run when a recorded interaction started a separate turn. */
  continuedFromRunId?: string
  /** Separate turns recorded under this Run. Follow a child Run for its own results and decisions. */
  continuations?: {
    runId: string
    requestId: string
    status: RunStatus
    failureCode?: RunFailureCode
  }[]
  id: string
  sessionId: string
  projectId: string
  cwd: string
  status: RunStatus
  startedAt: number
  cancelRequestedAt?: number
  cancelledAt?: number
  completedAt?: number
  output?: string
  error?: string
  failureCode?: RunFailureCode
  /** Notebook evidence scoped to this research turn, independent of the outer Run status. */
  execution?: NotebookExecution
  artifacts: Artifact[]
  attention?: RunAttention
  interactionPolicy?: TaskInteractionPolicy
  review?: {
    started: boolean
    reason?: string
    id?: string
    lifecycle?: 'running' | 'complete' | 'error'
    outcome?: 'pass' | 'flagged' | null
    errorMessage?: string
  }
  preferredComputeHostIds: string[]
}

export type SessionStatus =
  'idle' | 'running' | 'waiting-for-user' | 'waiting-permission' | 'waiting-plan-approval' | 'error'

export type ExportReviewDecisionRequest = {
  operationId: string
  destinationPath: string
  expiresAt: number
  sizeBytes: number
  sha256: string
  source: 'user_relay'
  decision: 'approved' | 'rejected'
}

export type PackageOperation = {
  id: string
  kind: 'export' | 'import' | 'fork'
  state: 'running' | 'awaiting-selection' | 'cancelling' | 'succeeded' | 'cancelled' | 'failed'
  diagnostic?: {
    stage: string
    code: string
    causeSummary?: string
    retryable: boolean
    published: boolean
  }
  cleanupPending?: boolean
  session?: { projectId: string; sessionId: string }
  importTarget?: { projectId?: string; projectName?: string }
  sensitiveExportReview?: {
    expiresAt: number
    destination?: string
    fileDigest: { sizeBytes: number; checksum: string }
    agentDetails?: {
      fileScope: { fileCount: number; includesSessionHistory: true }
      findings: {
        source: 'session_metadata' | 'package_metadata' | 'research_file'
        rule: 'field' | 'assignment' | 'url' | 'token'
      }[]
    }
  }
  sensitiveExportDecision?: Omit<ExportReviewDecisionRequest, 'operationId' | 'source'> & {
    source: 'user_relay' | 'desktop'
  }
  agent?: {
    correlationId: string
    destinationPath?: string
    sourcePath?: string
    failure?:
      | 'destination-conflict'
      | 'requires-user'
      | 'content-changed'
      | 'export-review-expired'
      | 'invalid-archive'
      | 'invalid-member-name'
      | 'ro-crate-mismatch'
      | 'source-unavailable'
      | 'requires-update'
      | 'import-unconfirmed'
      | 'fork-waiting-approval'
      | 'fork-notebook-refused'
  }
  result?: {
    filePath?: string
    fileDigest?: { sizeBytes: number; checksum: string }
    imported?: { projectId: string; sessionId: string }
    packageSummary?: {
      title: string
      projectName: string
      branchCount: number
      messageCount: number
      fileCount: number
      totalBytes: number
      omissionCount: number
      externalOmissionCount: number
    }
    recovery?: {
      projectId: string
      sessionId: string
      operationId: string
      outcome: 'committed' | 'unconfirmed'
    }
  }
}

export type SessionOrigin = {
  importId: string
  sourceProjectId: string
  sourceSessionId: string
  importedAt: number
  manifestChecksum: string
}

export type Session = {
  id: string
  projectId: string
  title: string
  status: SessionStatus
  permissionProfile?: PermissionProfile
  autoReviewEnabled: boolean
  specialistId?: string
  delegationPolicy: DelegationPolicy
  pinned: boolean
  revision?: number
  archivedAt?: number
  createdAt: number
  updatedAt: number
  output?: string
  error?: string
  artifactCount: number
  /** Absent on services that do not publish this status. */
  readOnly?: boolean
  packageOrigin?: SessionOrigin
  forkOrigin?: SessionOrigin
  /** Live Notebook intent, with evidence scoped to its prompt when available. */
  execution?: NotebookExecution
}

export type SessionConfiguration = {
  sessionId: string
  projectId: string
  revision: number
  cwd: string
  specialistId?: string
  persisted: {
    agentConfiguration?: AgentConfiguration
    permissionProfile?: PermissionProfile
    autoReviewEnabled?: boolean
    memoryEnabled?: boolean
    delegationPolicy?: DelegationPolicy
    computeHosts: ComputeHosts
  }
  effective: {
    agentConfiguration?: AgentConfiguration
    permissionProfile: PermissionProfile
    autoReviewEnabled: boolean
    memoryEnabled: boolean
    delegationPolicy: DelegationPolicy
    computeHosts: ComputeHosts
  }
  availability: {
    agentConfiguration?: { available: boolean; reason?: string }
    specialist?: { available: boolean; reason?: string }
    computeHosts: Record<string, { available: boolean; reason?: string }>
  }
}

export type AgentRouting = {
  configured: { framework: AgentFramework; reviewer: ModelRouting; subagent: ModelRouting }
  effective: {
    reviewer:
      | { source: 'application_main'; providerId?: string; model?: string }
      | ({ source: 'fixed' } & Omit<Extract<ModelRouting, { mode: 'fixed' }>, 'mode'>)
    subagent:
      | { source: 'session_main' }
      | ({ source: 'fixed' } & Omit<Extract<ModelRouting, { mode: 'fixed' }>, 'mode'>)
  }
}

export type Artifact = {
  id: string
  artifactId?: string
  versionId?: string
  versionNumber?: number
  artifactRunId?: string
  producerRunId?: string
  kind: 'workspace-file' | 'external-file' | 'managed-file'
  path: string
  name?: string
  mimeType?: string
  size?: number
  mtimeMs?: number
  sha256?: string
}

export type ComputeHostAgentView = {
  providerId: string
  displayName: string
  sshAlias: string
  /** Effective non-secret target address resolved from the SSH alias, or the alias itself. */
  address?: string
  /** Effective SSH account resolved from the alias or an explicit user override. */
  username?: string
  /** Effective SSH port; defaults to 22 when the alias has no valid configured port. */
  port?: number
  shape: 'direct_ssh' | 'scheduler_cluster' | 'bridge_runner'
  executionMode: 'direct_ssh' | 'slurm'
  sshOverrides?: { user?: string; port?: number; identityFile?: string }
  authentication?: {
    mode: 'ssh_config' | 'password'
    credentialStatus: 'configured' | 'missing' | 'unavailable'
    revision: number
    lastVerifiedAt?: number
  }
  probeResult?: {
    ok: boolean
    probedAt: string
    exitCode: number | null
    errorTail: string | null
    authenticationCode?: string
    authenticationRevision?: number
    sshConnected?: boolean
    commandExecutable?: boolean
    scratchWritable?: boolean
    schedulerAvailable?: boolean
    scratchPath?: string
    os?: string
    cpus?: number
    memMib?: number
    gpus?: Array<{ type: string; count: number }>
    detectedScheduler?: 'slurm' | 'pbs' | 'lsf' | 'none'
    controllerAvailable?: boolean
    accountingAvailable?: boolean
  }
}

export type SaveComputeHostRequest = {
  providerId?: string
  sshAlias?: string
  address?: string
  displayName?: string
  username?: string
  user?: string
  port?: number
  identityFile?: string
  executionMode?: 'direct_ssh' | 'slurm'
}

export type ComputeHostTestResult = {
  providerId: string
  probe: NonNullable<ComputeHostAgentView['probeResult']>
}

export type ListComputeHostsRequest = {
  cursor?: string
  limit?: number
}

export type ComputeHostPage = {
  hosts: readonly ComputeHostAgentView[]
  nextCursor?: string
}

export type ComputeHostRemovalResult = {
  providerId: string
  removed: boolean
  blockedByJobs: boolean
  blockingJobs?: Array<Record<string, unknown>>
}

export type ComputeHostPasswordHandoffStatus = {
  handoffId: string
  action: 'create' | 'reset' | 'change'
  status: 'pending' | 'processing' | 'completed' | 'failed'
  operationId: string
  providerId?: string
  sshAlias?: string
  displayName?: string
  username?: string
  port?: number
  identityFile?: string
  executionMode?: 'direct_ssh' | 'slurm'
  authenticationMode?: 'ssh_config' | 'password'
  expectedRevision?: number
  resultRevision?: number
  errorCode?: string
  createdAt: number
  updatedAt: number
}

/** Service-owned Literature records; the schema follows the running service version. */
export type LiteratureItem = { id: string; item: Record<string, unknown> } & Record<string, unknown>

export type LiteratureSearchPage = {
  entries: LiteratureItem[]
  totalCount?: number
  nextOffset?: number
}

export type CitationStyle = {
  id: string
  title: string
  source: 'built-in' | 'team' | 'custom'
  summary?: string
  rights?: string
}

export type CitationLocale = 'en-US' | 'zh-CN'

export type LiteratureDuplicatePolicy = 'reuse' | 'separate' | 'fill-missing'

type LiteratureImportRequest = { selectedItemIndexes?: number[] } & (
  { content: string; items?: never } | { items: Record<string, unknown>[]; content?: never }
) &
  (
    | {
        mode: 'preview'
        duplicatePolicy?: never
        onTrashedMatch?: never
        collectionId?: never
        projectId?: never
      }
    | {
        mode: 'commit'
        duplicatePolicy?: LiteratureDuplicatePolicy
        onTrashedMatch?: 'reject'
        collectionId?: string
        projectId?: string
      }
  )

export type LiteratureReadingStatus = 'unread' | 'reading' | 'read'

export type LiteratureReceipt = { kind: 'item' | 'collection' | 'candidate'; id: string } & Record<
  string,
  unknown
>

export type LiteratureImportResult = {
  format: 'bibtex' | 'ris' | 'nbib' | 'items'
  entries: Array<
    {
      index: number
      title: string
      status: string
      existingItemId?: string
      existingItemInTrash?: true
    } & Record<string, unknown>
  >
  errors: Array<{ preview: string; error: string }>
  truncated: boolean
  imported?: { itemIds: string[]; createdCount: number; reusedCount: number }
} & Record<string, unknown>

export type FormattedReferences = {
  references: Array<{ itemId: string; reference: string; inText: string }>
  exports: { bibtex: string; ris: string }
}

export class OpenScienceApiError extends Error {
  requestId?: string
  code: string
  status?: number
  correlationId?: string
}

export class OpenScienceClient {
  /** Configuration root of a service selected by connectToOpenScience. */
  readonly configRoot?: string
  constructor(options: {
    baseUrl: string
    token: string
    fetch?: typeof globalThis.fetch
    sleep?: (milliseconds: number) => Promise<void>
    requestTimeoutMs?: number
  })
  health(options?: RequestOptions): Promise<unknown>
  bootstrap(request: BootstrapRequest, options?: RequestOptions): Promise<BootstrapResult>
  installCli(
    options?: RequestOptions
  ): Promise<{ installed: boolean; onPath: boolean; target: string; pathHint?: string }>
  doctor(options?: RequestOptions): Promise<DoctorReport>
  prepareNotebookEnvironment(
    language: 'python' | 'r',
    options?: RequestOptions
  ): Promise<Record<string, never>>
  listNotebookRuntimes(
    language: NotebookRuntimeSelection['language'],
    options?: RequestOptions
  ): Promise<NotebookRuntime[]>
  registerNotebookInterpreter(
    input: { language: NotebookRuntimeSelection['language']; path: string },
    options?: RequestOptions
  ): Promise<NotebookRuntime>
  enableNotebookRuntime(
    input: NotebookRuntimeSelection,
    options?: RequestOptions
  ): Promise<NotebookRuntime>
  executeNotebook(
    requestId: string,
    input: {
      projectId: string
      sessionId: string
      branchId: string
      code: string
      language: 'python' | 'r'
      environment?: string
      timeoutMs?: number
      helperModules?: string[]
    },
    options?: RequestOptions
  ): Promise<NotebookExecutionReceipt | DirectNotebookExecutionStatus>
  getNotebookRun(
    requestId: string,
    scope: { projectId: string; sessionId: string; branchId: string },
    options?: RequestOptions
  ): Promise<NotebookRunResult | DirectNotebookExecutionStatus>
  startNotebookEnvironmentOperation(
    request: NotebookEnvironmentOperationRequest,
    options?: RequestOptions
  ): Promise<NotebookEnvironmentOperation>
  startNotebookProtectionOperation(
    operationId: string,
    options?: RequestOptions
  ): Promise<NotebookProtectionOperation>
  getNotebookProtectionOperation(
    operationId: string,
    options?: RequestOptions
  ): Promise<NotebookProtectionOperation>
  getNotebookEnvironmentOperation(
    target: NotebookEnvironmentOperationTarget,
    options?: RequestOptions
  ): Promise<NotebookEnvironmentOperation>
  cancelNotebookEnvironmentOperation(
    target: NotebookEnvironmentOperationTarget,
    options?: RequestOptions
  ): Promise<NotebookEnvironmentOperation>
  listRuntimes(options?: RequestOptions): Promise<AgentRuntime[]>
  listComputeHosts(
    request?: ListComputeHostsRequest,
    options?: RequestOptions
  ): Promise<ComputeHostPage>
  saveComputeHost(
    request: SaveComputeHostRequest,
    options?: RequestOptions
  ): Promise<ComputeHostAgentView>
  testComputeHost(providerId: string, options?: RequestOptions): Promise<ComputeHostTestResult>
  removeComputeHost(providerId: string, options?: RequestOptions): Promise<ComputeHostRemovalResult>
  setComputeHostPassword(
    request: Record<string, unknown>,
    options?: RequestOptions
  ): Promise<ComputeHostPasswordHandoffStatus>
  getComputeHostPasswordHandoff(
    handoffId: string,
    options?: RequestOptions
  ): Promise<ComputeHostPasswordHandoffStatus>
  submitComputeHostPassword(
    handoffId: string,
    password?: string,
    options?: RequestOptions
  ): Promise<ComputeHostPasswordHandoffStatus>
  listConnectors(options?: RequestOptions): Promise<ConnectorsSnapshot>
  getConnector(
    id: string,
    options?: RequestOptions
  ): Promise<ConnectorDetailView | CustomServerView>
  setConnectorEnabled(
    id: string,
    enabled: boolean,
    options?: RequestOptions
  ): Promise<ConnectorsSnapshot>
  addConnector(
    request: AddCustomServerRequest,
    options?: RequestOptions
  ): Promise<ConnectorsSnapshot>
  updateConnector(
    id: string,
    request: ConnectorConfiguration,
    options?: RequestOptions
  ): Promise<ConnectorsSnapshot>
  removeConnector(id: string, options?: RequestOptions): Promise<ConnectorsSnapshot>
  testConnector(id: string, options?: RequestOptions): Promise<ConnectorTestResult>
  listCredentials(options?: RequestOptions): Promise<CredentialsSnapshot>
  createCredential(
    request: CredentialInput,
    options?: RequestOptions
  ): Promise<CreateDeviceCredentialResult>
  updateCredential(
    id: string,
    request: { displayName?: string; secret?: string },
    options?: RequestOptions
  ): Promise<CredentialsSnapshot>
  listProjects(options?: RequestOptions & { includeArchived?: boolean }): Promise<Project[]>
  listProjectFiles(
    request: {
      projectId: string
      collection?:
        { kind: 'all' } | { kind: 'uploads' } | { kind: 'sessionArtifacts'; sessionId: string }
      search?: { filenameContains: string; excludedSessionIds?: string[] }
      cursor?: string
      limit?: number
    },
    options?: RequestOptions
  ): Promise<ProjectFilesPage>
  readProjectFile(
    request: {
      projectId: string
      source: ProjectFileSource
      sourceFileId: string
      sourceVersionId: string
      offset?: number
      limit?: number
    },
    options?: RequestOptions
  ): Promise<ReadProjectFileResult>
  createProject(
    request: {
      name: string
      description?: string
      agentContext?: string
    },
    options?: RequestOptions
  ): Promise<Project>
  updateProject(
    projectId: string,
    request: {
      expectedUpdatedAt: number
      name?: string
      description?: string
      agentContext?: string
    },
    options?: RequestOptions
  ): Promise<Project>
  updateProjectArchive(
    projectId: string,
    request: { archived: boolean; expectedArchiveRevision: number },
    options?: RequestOptions
  ): Promise<Project>
  getProjectSessionDefaults(
    projectId: string,
    options?: RequestOptions
  ): Promise<{
    projectId: string
    updatedAt: number
    configured: ProjectSessionDefaults
    availability: {
      agentConfiguration?: { available: boolean; reason?: string }
      specialist?: { available: boolean; reason?: string }
      computeHosts: Record<string, { available: boolean; reason?: string }>
    }
  }>
  updateProjectSessionDefaults(
    projectId: string,
    request: {
      expectedUpdatedAt: number
      patch: ProjectSessionDefaultsPatch
    },
    options?: RequestOptions
  ): ReturnType<OpenScienceClient['getProjectSessionDefaults']>
  listSessions(
    projectId?: string,
    options?: RequestOptions & { includeArchived?: boolean }
  ): Promise<Session[]>
  updateSessionArchive(
    sessionId: string,
    request: { projectId: string; archived: boolean; expectedRevision: number },
    options?: RequestOptions
  ): Promise<Session>
  generateSessionFilm(
    request: SessionFilmScope,
    options?: RequestOptions
  ): Promise<SessionFilmStatus>
  getSessionFilm(request: SessionFilmScope, options?: RequestOptions): Promise<SessionFilmStatus>
  cancelSessionFilm(
    request: SessionFilmScope & { expectedStartedAt: number },
    options?: RequestOptions
  ): Promise<SessionFilmStatus>
  exportSessionFilm(
    request: SessionFilmScope & { filmId: string } & (
        { format: 'html' } | { format: 'mp4'; resolution?: '720p' | '1080p' | '4k' }
      ),
    options?: RequestOptions
  ): Promise<Response>
  getSession(sessionId: string, options?: RequestOptions & { projectId?: string }): Promise<Session>
  getSessionUrl(
    request: { projectId: string; sessionId: string },
    options?: RequestOptions
  ): Promise<{
    projectId: string
    sessionId: string
    url: string
    access: 'local'
    requiresLogin: boolean
  }>
  uploadProjectFile(
    projectId: string,
    request: { sessionId: string; sourcePath: string; requestId: string; fileName?: string },
    options?: RequestOptions
  ): Promise<{
    requestId: string
    operationId: string
    projectId: string
    sessionId: string
    source: 'upload'
    sourceFileId: string
    sourceVersionId: string
    name: string
    sizeBytes: number
    checksum: string
    status: 'completed'
    /** Suggested arguments when the user requested analysis. Add a new requestId and prompt. */
    next?: [
      {
        action: 'start_run'
        arguments: { projectId: string; sessionId: string; uploadVersionIds: string[] }
        message: string
      }
    ]
  }>
  getProjectFileUpload(
    requestId: string,
    options?: RequestOptions
  ): Promise<{
    requestId: string
    operationId: string
    projectId: string
    sessionId: string
    status: 'pending' | 'completed' | 'failed' | 'unconfirmed'
    result?: Awaited<ReturnType<OpenScienceClient['uploadProjectFile']>>
    error?: { code: string; message: string }
  }>
  listSessionBranches(
    request: { projectId: string; sessionId: string; cursor?: string; limit?: number },
    options?: RequestOptions
  ): Promise<{
    projectId: string
    sessionId: string
    revision: number
    activeFrameId: string
    activeBranchId?: string
    items: Array<{
      frameId: string
      branchId: string
      kind?: 'root' | 'reviewer' | 'delegate' | 'compatibility'
      active: boolean
    }>
    nextCursor?: string
  }>
  listSessionHistory(
    request: {
      projectId: string
      sessionId: string
      branchId: string
      beforeCursor?: string
      limit?: number
    },
    options?: RequestOptions
  ): Promise<{
    projectId: string
    sessionId: string
    frameId: string
    branchId: string
    revision: number
    items: Array<{
      id: string
      role: 'user' | 'agent'
      status: 'complete' | 'streaming' | 'error'
      content: string
      createdAt: number
      truncated: boolean
    }>
    beforeCursor?: string
  }>
  listNotebookRuns(
    request: {
      projectId: string
      sessionId: string
      branchId: string
      cursor?: string
      limit?: number
    },
    options?: RequestOptions
  ): Promise<{
    projectId: string
    sessionId: string
    branchId: string
    items: Array<{
      runId: string
      cellId: string
      source: 'agent' | 'user'
      kernelKind: 'python' | 'r' | 'repl' | 'bash'
      status: string
      startedAt: number
      endedAt?: number
      messageBranchId?: string
      hasOutput?: boolean
      truncated?: boolean
    }>
    nextCursor?: string
  }>
  getNotebookRunDetail(
    request: { projectId: string; sessionId: string; branchId: string; runId: string },
    options?: RequestOptions
  ): Promise<{
    projectId: string
    sessionId: string
    branchId: string
    runId: string
    cellId: string
    source: 'agent' | 'user'
    kernelKind: 'python' | 'r' | 'repl' | 'bash'
    status: string
    startedAt: number
    endedAt?: number
    script: string
    scriptTruncated: boolean
    stdout: string
    stderr: string
    traceback: string
    outputReferences: Array<{
      index: number
      type: string
      mimeTypes?: string[]
      deferredImageTypes?: string[]
      truncated?: boolean
    }>
    textTruncated: boolean
    outputTruncated: boolean
    truncated?: boolean
  }>
  readNotebookRunOutput(
    request: {
      projectId: string
      sessionId: string
      branchId: string
      runId: string
      offset?: number
    } & NotebookRunOutputSelection,
    options?: RequestOptions
  ): Promise<NotebookRunOutputPage>
  getNotebookResources(
    request: { projectId: string; sessionId: string; operationId?: string },
    options?: RequestOptions
  ): Promise<{
    projectId: string
    sessionId: string
    revision?: string
    activityRevision?: string
    resources?: Array<{
      id: string
      activeWorkId?: string
      group: string
      kind?: string
      phase: string
      laneKey?: string
      environment?: string
    }>
    pendingDecisions: Array<{ projectId: string; sessionId: string; refusalId: string }>
    releaseBlockedReason?: string
    operationId?: string
    status?: 'unconfirmed'
    next?: Array<{
      action: 'get_notebook_resources'
      arguments: { projectId: string; sessionId: string }
    }>
    releases?: Array<{ operationId: string; status: 'releasing' | 'released' | 'partial' }>
    release?: {
      operationId: string
      projectId: string
      sessionId: string
      revision: string
      status: 'releasing' | 'released' | 'partial'
    }
  }>
  releaseNotebookResources(
    request: {
      projectId: string
      sessionId: string
      revision: string
      confirmation?: { accepted: true; resourceIds: string[]; activityRevision?: string }
    },
    options?: RequestOptions
  ): ReturnType<OpenScienceClient['getNotebookResources']>
  switchSessionBranch(
    request: {
      projectId: string
      sessionId: string
      frameId: string
      branchId: string
      previousBranchId: string
      expectedRevision: number
    },
    options?: RequestOptions
  ): Promise<{
    projectId: string
    sessionId: string
    frameId: string
    branchId: string
    previousBranchId: string
    revision: number
    changed: boolean
  }>
  getSessionConfiguration(
    sessionId: string,
    options?: RequestOptions & { projectId?: string }
  ): Promise<SessionConfiguration>
  updateSessionConfiguration(
    sessionId: string,
    request: {
      expectedRevision: number
      projectId?: string
      agentConfiguration?: {
        providerId?: string
        model?: string | null
        reasoningEffort?: ReasoningEffort
      }
      permissionProfile?: PermissionProfile
      autoReviewEnabled?: boolean
      memoryEnabled?: boolean
      delegationPolicy?: DelegationPolicy
      computeHosts?: ComputeHosts
    },
    options?: RequestOptions
  ): Promise<SessionConfiguration>
  getAgentRouting(options?: RequestOptions): Promise<AgentRouting>
  updateAgentRouting(
    request: { framework?: AgentFramework; reviewer?: ModelRouting; subagent?: ModelRouting },
    options?: RequestOptions
  ): Promise<AgentRouting>
  getSessionPlan(sessionId: string, options?: RequestOptions): Promise<SessionPlan | null>
  listInteractions(
    scope: TaskInteractionScope,
    options?: RequestOptions
  ): Promise<TaskInteractionReference[]>
  getInteraction(
    interactionId: string,
    scope: TaskInteractionScope,
    options?: RequestOptions
  ): Promise<TaskInteraction>
  setRunInteractionMode(
    runId: string,
    request: { expectedRevision: number; interactionMode: TaskInteractionMode },
    options?: RequestOptions
  ): Promise<TaskInteractionPolicy>
  respondPermission(
    interactionId: string,
    scope: TaskInteractionScope,
    response: TaskInteractionDecision & {
      optionId: string
      expectedRevision: number
      expectedBranchId: string
      expectedLanguage?: NotebookReviewLanguage
    },
    options?: RequestOptions
  ): Promise<{ changed: boolean; interaction: PermissionInteraction }>
  answerQuestion(
    interactionId: string,
    scope: TaskInteractionScope,
    response: QuestionResponse,
    options?: RequestOptions
  ): Promise<{ changed: boolean; interaction: QuestionInteraction }>
  respondSessionPlan(
    sessionId: string,
    response: TaskInteractionDecision & {
      projectId?: string
      artifactVersionId: string
      expectedRevision: number
      expectedBranchId: string
    } & (
        | { decision: 'approved' | 'rejected'; feedback?: never }
        | { feedback: string; decision?: never }
      ),
    options?: RequestOptions
  ): Promise<PlanResponse>
  forkSession(
    projectId: string,
    sessionId: string,
    options?: RequestOptions
  ): Promise<{ projectId: string; sessionId: string } | null>
  startAgentPackageFork(
    projectId: string,
    sessionId: string,
    correlationId: string,
    options?: RequestOptions
  ): Promise<PackageOperation>
  exportSessionPackage(
    projectId: string,
    sessionId: string,
    destinationPath: string,
    options?: RequestOptions
  ): Promise<{ saved: boolean; filePath?: string }>
  startAgentPackageExport(
    projectId: string,
    sessionId: string,
    destinationPath: string,
    correlationId: string,
    options?: RequestOptions
  ): Promise<PackageOperation>
  getPackageOperation(
    options?: RequestOptions & { operationId?: string; correlationId?: string }
  ): Promise<PackageOperation | null>
  retryPackageCleanup(
    operationId: string,
    options?: RequestOptions
  ): Promise<PackageOperation | null>
  respondExportReview(
    request: ExportReviewDecisionRequest,
    options?: RequestOptions
  ): Promise<PackageOperation>
  startAgentPackageImport(
    sourcePath: string,
    target: { projectId?: string; projectName?: string },
    correlationId: string,
    options?: RequestOptions
  ): Promise<PackageOperation>
  checkAgentPackageSource(
    sourcePath: string,
    options?: RequestOptions
  ): Promise<{ profile: string; sourceReadable: boolean }>
  importSessionPackage(
    target: { projectId?: string; projectName?: string },
    sourcePath: string,
    options: { nonInteractive: true },
    rpcOptions?: RequestOptions
  ): Promise<{ projectId: string; sessionId: string } | null>
  submitRun(requestId: string, request: RunRequest, options?: RequestOptions): Promise<Submission>
  continueNotebook(
    requestId: string,
    request: NotebookContinuationRequest,
    options?: RequestOptions
  ): Promise<Submission>
  getSubmission(requestId: string, options?: RequestOptions): Promise<Submission>
  waitForSubmission(
    requestId: string,
    options: RequestOptions & { pollIntervalMs?: number; returnReceipt: true }
  ): Promise<Submission>
  waitForSubmission(
    requestId: string,
    options?: RequestOptions & { pollIntervalMs?: number }
  ): Promise<Run>
  startRun(
    request: RunRequest & { otelTraces: true },
    options: RequestOptions & { requestId: string }
  ): Promise<Run>
  startRun(request: RunRequest & { otelTraces?: never }, options?: RequestOptions): Promise<Run>
  getRun(runId: string, options?: RequestOptions): Promise<Run>
  /** Explicitly cancels the server run and waits for finalization. */
  cancelRun(runId: string, options?: RequestOptions): Promise<Run>
  waitForRun(
    runId: string,
    options?: {
      /** Finite positive delay between polls; defaults to 250 milliseconds. */
      pollIntervalMs?: number
      /** Returns a still-running run when it needs attention; defaults to false. */
      returnOnAttention?: boolean
      /** Stops local waiting without cancelling the run. */
      signal?: AbortSignal
      /** Total wait budget; omitted means no total deadline. Each poll retains requestTimeoutMs. */
      timeoutMs?: number
    }
  ): Promise<Run>
  listArtifacts(sessionId: string, options?: RequestOptions): Promise<Artifact[]>
  /** Searches the global Literature library, optionally limited to one Project. */
  searchLiterature(
    request?: { query?: string; projectId?: string; offset?: number; limit?: number },
    options?: RequestOptions
  ): Promise<LiteratureSearchPage>
  getLiteratureItem(itemId: string, options?: RequestOptions): Promise<LiteratureItem>
  listCitationStyles(options?: RequestOptions): Promise<CitationStyle[]>
  formatReferences(
    request: { itemIds: string[]; styleId: string; locale: CitationLocale },
    options?: RequestOptions
  ): Promise<FormattedReferences>
  /** Searches PubMed's first 9,999 matches; offset is 0–9,998 and limit is 1–50. */
  searchLiteratureSource(
    request: { source: 'pubmed'; query: string; offset?: number; limit?: number },
    options?: RequestOptions
  ): Promise<{
    source: 'pubmed'
    query: string
    total: number
    searchableTotal: number
    offset: number
    nextOffset: number | null
    items: Record<string, unknown>[]
    omittedPmids: string[]
    /** Subset of omittedPmids identified as unsupported PubMed book or chapter records. */
    unsupportedBookPmids?: string[]
    unmatchedTerms?: string[]
  }>
  /** Resolves a DOI, pmid:, pmcid: or arxiv: identifier through the service without saving it. */
  getReferenceMetadata(
    identifier: string,
    options?: RequestOptions
  ): Promise<Record<string, unknown>>
  /** Preview never saves. Commit links imported records to projectId after import when supplied. */
  importLiterature(
    request: LiteratureImportRequest,
    options?: RequestOptions
  ): Promise<LiteratureImportResult>
  /** Resolves metadata, then adds or reuses the matching library record. */
  createLiteratureItem(identifier: string, options?: RequestOptions): Promise<LiteratureReceipt>
  setProjectLiterature(
    projectId: string,
    itemIds: string[],
    included: boolean,
    options?: RequestOptions
  ): Promise<{ projectId: string; itemIds: string[]; included: boolean }>
  createLiteratureCollection(
    request: { name: string; description?: string; parentId?: string },
    options?: RequestOptions
  ): Promise<LiteratureReceipt>
  setCollectionLiterature(
    collectionId: string,
    itemIds: string[],
    included: boolean,
    options?: RequestOptions
  ): Promise<{ collectionId: string; itemIds: string[]; included: boolean }>
  setLiteratureReadingStatus(
    itemIds: string[],
    readingStatus: LiteratureReadingStatus,
    options?: RequestOptions
  ): Promise<{ itemIds: string[]; readingStatus: LiteratureReadingStatus }>
  /** `deleted` moves records to the trash; `active` restores them. */
  setLiteratureLifecycle(
    itemIds: string[],
    state: 'active' | 'deleted',
    options?: RequestOptions
  ): Promise<{ itemIds: string[]; state: 'active' | 'deleted' }>
  downloadArtifact(artifactId: string, options?: RequestOptions): Promise<Response>
  events(options?: {
    idleTimeoutMs?: number
    signal?: AbortSignal
    WebSocket?: typeof globalThis.WebSocket
  }): AsyncIterable<TaskEvent> & { ready: Promise<void> }
}

export function connectToOpenScience(options?: {
  configRoot?: string
  env?: Record<string, string | undefined>
  fetch?: typeof globalThis.fetch
  requestTimeoutMs?: number
  signal?: AbortSignal
}): Promise<OpenScienceClient>

export interface SessionFilmScope {
  sessionId: string
  projectId?: string
  branchId?: string
  mode?: 'research-explanation' | 'operation-replay' | 'scene-video'
}
export interface SessionFilmStatus extends SessionFilmScope {
  projectId: string
  mode: NonNullable<SessionFilmScope['mode']>
  progress?: {
    phase:
      | 'preparing'
      | 'writing'
      | 'loading'
      | 'voice'
      | 'alignment'
      | 'mixing'
      | 'build'
      | 'publishing'
      | 'rendering'
      | 'encoding'
      | 'verifying'
      | 'repairing'
      | 'completed'
      | 'cancelled'
      | 'failed'
    startedAt: number
    endedAt?: number
    completed?: number
    total?: number
    completedLines?: number
    totalLines?: number
  }
  filmStep?: number
  generationBlock?: 'unavailable' | 'empty' | 'awaiting-reply' | 'busy'
  canResume?: boolean
  error?: string
  preflightError?: string
  result?: { filmId: string; title: string; duration: number }
}
