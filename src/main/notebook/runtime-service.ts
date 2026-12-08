import { environmentChildCleanup, type EnvironmentChildCleanup } from '@aipoch/environment'
import type { NotebookExecutionRefusal } from '../../shared/execution-recovery'
import type {
  NotebookMemoryPolicyState,
  NotebookMemoryPolicyStateRequest
} from '../../shared/notebook-memory'
import { recoverAnchoredRemoval, removeAnchoredFile } from '../uploads/atomic-no-replace-publisher'
import { withDataRootWrite } from '../storage/migration-state'
import {
  forceCloseRetainedInstaller,
  hasVerifiedRetainedInstaller,
  type NotebookOwnedResource
} from './owned-resources'
import {
  NotebookResourceReleaseOwner,
  type ExternalNotebookReleaseReview
} from './resource-release'
import type {
  NotebookProjectResources,
  NotebookProjectResourcesRequest,
  NotebookResourceRelease,
  NotebookResourceReleaseRequest,
  ReleaseNotebookSessionResourcesRequest
} from '../../shared/notebook-resources'
import type { NotebookDependencyAnalyzer } from '@aipoch/notebook-analysis'
import { randomUUID } from 'node:crypto'
import { NotebookIdleReclamation } from './idle-reclamation'
import {
  createNotebookExecutionAdmission,
  createNotebookMemoryPolicy,
  notebookExecutionAdmission,
  withNotebookExecutionAdmission,
  NotebookExecutionAdmissionError,
  type NotebookMemoryPolicyPort,
  type NotebookExecutionAdmission
} from './execution-admission'
import {
  ABANDONED_NOTEBOOK_PREPARATION,
  NotebookExecutionIntentOwner,
  notebookExecutionIntent,
  notebookUserOperation,
  type NotebookExecutionIntent,
  type NotebookExecutionIntentDeletion,
  type NotebookExecutionOriginScope,
  type NotebookExecutionIntentScope,
  type NotebookExecutionContinuation
} from './execution-intent'
import { NotebookProcessMonitor, type MonitoredInterpreter } from './process-monitor'
import type {
  NotebookProcessMonitorSnapshot,
  NotebookProcessMonitorRequest,
  TerminateNotebookProcessRequest
} from '../../shared/notebook-process-monitor'
import { existsSync, realpathSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { ReplayRunIndex } from '../../shared/replay'
import { desktopFileInteraction } from '../desktop-interaction'
import { runtimeMetadata, runtimeMetadataIfConfigured } from '../runtime-metadata'
import { createNotebookDependencyAnalyzer } from './dependency-analysis-adapter'
import { installEnvironmentPackages, verifyExecutable } from './environment-process'
import { resolveNotebookMicromamba as resolveMicromamba } from './environment-resources'
import type {
  NotebookExecutionRequest,
  NotebookExecutionResult,
  NotebookExecutor
} from './execution-contract'

import type { RuntimeDiagnosticLogger } from '@aipoch/diagnostics/node'
import { createLogger, errorLogFields } from '@aipoch/diagnostics/node'
import type { InstallDeps, MicromambaRunner } from '@aipoch/environment'
import {
  DEFAULT_PY_ENV,
  DEFAULT_R_ENV,
  EnvironmentStateTracker,
  NotebookRecoveryCoordinator,
  NotebookRuntimeRepairPolicy,
  envPrefix,
  managedNotebookWorkingCache,
  pythonBin,
  rBin,
  rScriptBin,
  resolveEnvName,
  type EnvironmentCaptureTarget
} from '@aipoch/environment'
import type {
  DiscoveredInterpreter,
  NotebookEnvironmentLock,
  ProvisionProgress
} from '@aipoch/environment/contracts'
import type { NotebookSourceFileAccessContext } from '@aipoch/notebook-analysis/contracts'
import { analyzePowerShellCodeRisk, type NotebookCodeRisk } from '@aipoch/notebook-code-risk'
import {
  analyzeNotebookCodeRiskOffMainThread,
  analyzeNotebookSourceFileAccessOffMainThread,
  analyzeNotebookSourceOffMainThread
} from './source-analysis-worker'
import type { GrantedLocalRoot } from '../../shared/local-fs'
import type { PendingNotebookReview } from '../../shared/acp-permission-contract'
import type { PackageMirror } from '../../shared/mirror'
import type {
  AbortNotebookCodeCellRequest,
  AppendNotebookCodeCellRequest,
  BeginNotebookCodeCellRequest,
  ExecuteNotebookCodeRequest,
  ExecuteNotebookControlRequest,
  ExecuteShellRequest,
  ExportNotebookAllRequest,
  ExportNotebookAllResult,
  ExportNotebookKernelRequest,
  ExportNotebookResult,
  FinishNotebookCodeCellRequest,
  NotebookBackgroundRunLookupRequest,
  NotebookBackgroundRunReceipt,
  NotebookBackgroundRunResult,
  NotebookCell,
  NotebookNamespaceRequest,
  NotebookNamespaceSnapshot,
  NotebookProjectActivity,
  NotebookProjectActivityRequest,
  NotebookProjectBackgroundRunActivity,
  NotebookRestartRequest,
  NotebookRunRecord,
  NotebookRunSummary,
  NotebookSessionReference,
  NotebookBackgroundTaskSnapshot,
  NotebookRunFigureRequest,
  NotebookRunEvidenceRequest,
  NotebookRunEvidenceSnapshot,
  NotebookSessionRequest,
  NotebookSessionState,
  NotebookSessionStateRequest,
  RequestNotebookNetworkAccessRequest,
  RequestNotebookNetworkAccessResult,
  RunNotebookCellRequest,
  ShellRuntimeBinding
} from '../../shared/notebook'
import {
  NOTEBOOK_STATE_HISTORY_FRAME_ID_LIMIT_BYTES,
  NOTEBOOK_STATE_HISTORY_PAGE_LIMIT,
  NOTEBOOK_STATE_TARGET_RUN_LIMIT,
  NotebookBackgroundRunError,
  isNotebookRunCursor,
  parseNotebookLanguage
} from '../../shared/notebook'
import type {
  InstallRequest,
  ManageEnvironmentsRequest,
  ManageEnvironmentsResult
} from '../../shared/notebook-env'
import { type InstallResult } from '../../shared/notebook-env'
import type { NotebookLanguage } from '../../shared/notebook-language-contract'
import type {
  NotebookRuntimeBindings,
  NotebookRuntimeListing,
  RuntimeBindingOperationResult,
  RuntimeEnablement,
  RuntimeUsage
} from '../../shared/notebook-runtime'
import { resolveProjectId, type ProjectIdScope } from '../../shared/project-scope'
import { englishNativeTranslator, type NativeTranslator } from '../locale/main-process-messages'
import type { NotebookRuntimeSettings } from '../settings/capabilities'
import { isImportedResearchSession } from '../storage/session-package-state'
import { publishUserFile } from '../user-file-publisher'
import { NotebookDataExecutionAdmissionOwner } from './data-execution-admission'
import {
  NotebookEnvironmentManagementOwner,
  type NotebookEnvironmentManager
} from './environment-management'
import { NotebookEnvironmentOperations, type DefaultEnvProvisioner } from './environment-operations'
import {
  NotebookExecutionOwner,
  type NotebookControlCompletionInterceptor,
  type NotebookControlResult
} from './execution-owner'
import { NotebookExportReader } from './export-reader'
import type { NotebookKernelExecutorOptions } from './kernel-executor'
import { KernelProcessLifecycleOwner } from './kernel-process-lifecycle.windows-posix'
import {
  createRootNotebookLane,
  notebookLaneKey,
  notebookLaneScope,
  type NotebookLaneIdentity
} from './lane-identity'
import type { ProbeDeps } from './mirror-probe'
import {
  NotebookPackageOperations,
  type InspectPackagesRequest,
  type InspectPackagesResult
} from './package-operations'
import { sandboxedPackageSpawn } from './package-process-sandbox'
import { parsePowerShellSearchCommands } from './powershell-search-parser'
import type { NotebookProcessSandbox } from './process-sandbox'
import {
  NotebookRunRepository,
  getNotebookFileEvidenceLocation,
  getRuntimeRoot
} from './repository'
import { NotebookRunTerminalizationOwner } from './run-terminalization'
import { NotebookRuntimeBindingOwner } from './runtime-binding'
import { readTrustedNotebookBindingPermissionPrompts } from './runtime-binding-admission'
import { NotebookRuntimeRepairOwner, type ExplicitRuntimeRepairTarget } from './runtime-repair'
import { saveIpynbAll } from './save-ipynb-all'
import {
  type NotebookSessionAggregate,
  type NotebookSessionMcpRpcConnection,
  type NotebookSessionResolvedInterpreter,
  type NotebookSessionRuntimeBinding
} from './session-aggregate'
import {
  NotebookSessionLifecycleOwner,
  type NotebookExecutorLifecycleCallbacks,
  type NotebookSessionLifecycleCallbacks
} from './session-lifecycle'
import { NotebookSessionReadModel, type NotebookHandoffContext } from './session-read-model'
import { NotebookSessionRegistry } from './session-registry'
import { detachedShellMechanism } from './shell-detachment-policy.windows-posix'
import type { NotebookShellProcess } from './shell-process'
import { NotebookShellProcessAdapter } from './shell-process'
import type { NotebookShellResult } from './shell-process-contract'
import { ShellProcessOwnershipRegistry } from './shell-process-ownership.windows-posix'
import type {
  ShellFolderAccessOutcome,
  ShellFolderAccessRequest
} from './shell-folder-access-approval'
import { defaultShellRuntimeBinding, shellRuntimePlatform } from './shell-runtime'
import {
  completeWorkingFileEvidence,
  deleteWorkingFileEvidenceProject
} from './working-file-observer'

import type {
  AgentResultFollowUpDelivery,
  BackgroundResultSourceRef
} from '../../shared/background-result-delivery'
import {
  notebookRunSourceRef,
  deliversNotebookResultToAgent
} from '../background-result-delivery/notebook-adapter'
import {
  NOTEBOOK_PREVIEW_HISTORY_BYTES,
  assertNotebookCodeAppendWithinLimit,
  assertNotebookCodeWithinLimit
} from './content-limits'
import { NotebookHelperModuleHost, type NotebookHelperModuleCatalog } from './helper-module-host'
import { deleteNotebookProjectInputs, deleteNotebookSessionInputs } from './input-staging'
import {
  deleteNotebookProjectPromptInputs,
  deleteNotebookSessionPromptInputs
} from './prompt-input-materialization'

// The default stays outside CN mirror routing when no explicit locale is injected.
const DEFAULT_LOCALE = 'en-US'

const EMPTY_NOTEBOOK_RUNTIME_SETTINGS: Pick<NotebookRuntimeSettings, 'getSnapshot'> &
  Partial<Pick<NotebookRuntimeSettings, 'setEnvironmentEnabled'>> = {
  getSnapshot: async (language) => ({
    language,
    runtimeEnablement: { enabled: {}, installAuthorized: {} },
    manualInterpreters: [],
    packageMirror: {}
  })
}

const appendDiagnosticLine = (stderr: string, line: string): string =>
  `${stderr}${stderr && !stderr.endsWith('\n') ? '\n' : ''}${line}\n`

const stripPrivateShellEvidence = (result: NotebookShellResult): NotebookShellResult => {
  if (!('sandboxViolationAnnotation' in result)) return result
  const publicResult = { ...result }
  delete publicResult.sandboxViolationAnnotation
  return publicResult
}

const formatShellFolderAccessMarker = (outcome: ShellFolderAccessOutcome): string | undefined => {
  if (outcome.status === 'granted') {
    return `FOLDER_ACCESS_GRANTED_RETRY_REQUIRED: After this command failed, the user interactively approved ${outcome.access} access for ${outcome.path} via a permission prompt (any earlier list_authorized_directories output is now outdated). The sandbox now allows ${outcome.access} access to ${outcome.path}. The failed command was not replayed automatically; check for partial side effects and retry explicitly.`
  }
  if (outcome.status === 'denied') {
    return `FOLDER_ACCESS_DENIED_BY_USER: After this command failed, the user denied the interactive folder access prompt for ${outcome.path}. Do not retry accessing this folder unless the user explicitly grants it.`
  }
  return undefined
}

// Composite routing key for a data run, matching the executor's resolveProcessKey: `${kind}:${env}`
// where kind is the language and env is the resolved env name. python:default-python and
// python:my-analysis are independent processes/queues; runs on the same key serialize.
const dataProcessKey = (language: NotebookLanguage, environment?: string): string =>
  `${language === 'r' ? 'r' : 'python'}:${resolveEnvName(language, environment)}`

type ResolvedInterpreter = NotebookSessionResolvedInterpreter

type NotebookDependencyAnalyzerPort = Pick<NotebookDependencyAnalyzer, 'project'> &
  Partial<Pick<NotebookDependencyAnalyzer, 'sourceFileAccessContext' | 'finalizeEpochs'>>

type NotebookMemoryRejectionContext = Pick<NotebookSessionReference, 'projectId' | 'sessionId'> & {
  workspaceCwd?: string
  source?: string
  inputKind?: string
  refusalId?: string
  messageBranchId?: string
  terminalTarget?: string
}
type NotebookRuntimeServiceCallbacks = NotebookSessionLifecycleCallbacks & {
  onExecutionRefused?: (refusal: NotebookExecutionRefusal) => void
  onMemoryPolicyChanged?: (
    state: import('./memory-policy').MemoryPolicyObservation,
    hasLiveResources: boolean
  ) => void
  onMemoryPolicyRejected?: (
    context: NotebookMemoryRejectionContext,
    state: import('./memory-policy').MemoryPolicyObservation
  ) => void
}

// Background execution is part of the normal Notebook contract. Environment flags remain an
// emergency/rollout override: unset means enabled, exact "1" enables, and any other explicit value
// disables the corresponding surface.
const backgroundExecutionEnabledByDefault = (environmentValue: string | undefined): boolean =>
  environmentValue === undefined || environmentValue === '1'

// The process-epoch connector RPC capability injected into the persistent control-plane REPL. The
// service retains it only while that REPL epoch owns the child, which captures it when spawned;
// epoch retirement revokes authority; invocation completion retains ownership of pending output.
type McpRpcConnection = NotebookSessionMcpRpcConnection
type McpRpcConnectionBinding = {
  sessionId: string
  projectId: string
  agentFrameId: string
  attemptId?: string
  executionCwd: string
}

type NotebookRuntimeServiceOptions = ProjectIdScope & {
  externalNotebookResources?: (scope: {
    projectId?: string
    sessionId?: string
  }) => NotebookOwnedResource[]
  holdExternalNotebookStarts?: (scope: NotebookExecutionIntentScope) => () => void
  memoryPolicy?: NotebookMemoryPolicyPort
  isSessionBusy?: (projectId: string, sessionId: string) => boolean | Promise<boolean>
  isSessionExporting?: (projectId: string, sessionId: string) => boolean
  admitSessionWork?: (projectId: string, sessionId: string, observation?: boolean) => () => void
  // Config root: source of the app-owned claude config dir (protected from the kernel). Never relocated.
  configRoot: string
  // Data root: where notebook workspaces, data, and the runtime install live (user-relocatable).
  dataRoot: string
  // Legacy all-local-execution override retained for tests and existing embedders. Dedicated
  // overrides take precedence so each public background API can be rolled out independently.
  backgroundExecutionEnabled?: boolean
  pythonRBackgroundExecutionEnabled?: boolean
  replBackgroundExecutionEnabled?: boolean
  shellBackgroundExecutionEnabled?: boolean
  repository?: NotebookRunRepository
  executorFactory?: (
    sessionId: string,
    lifecycle: NotebookExecutorLifecycleCallbacks
  ) => NotebookExecutor
  callbacks?: NotebookRuntimeServiceCallbacks
  onBackgroundRunTerminal?: (source: BackgroundResultSourceRef) => Promise<void>
  onBackgroundRunAdmitted?: (source: BackgroundResultSourceRef) => Promise<void>
  onBackgroundRunObserved?: (
    source: BackgroundResultSourceRef
  ) => Promise<AgentResultFollowUpDelivery>
  // Resolves the connector RPC connection to inject into the kernel spawn env. Usually set after
  // construction via setMcpRpcConnectionResolver, since the RPC server is constructed with this
  // service as a dependency (constructing them in the other order would cycle).
  getMcpRpcConnection?: (binding: McpRpcConnectionBinding) => Promise<McpRpcConnection>
  // Resolves the user-configured package mirror (settings). Optional/async so a synchronous test
  // double works just as well as the real disk-backed settings service.
  getPackageMirror?: () => PackageMirror | undefined | Promise<PackageMirror | undefined>
  // Stable, detached Settings capability used by runtime discovery and binding policy. Production
  // injects this named capability; isolated tests may omit it and receive a fail-safe empty policy.
  notebookRuntimeSettings?: Pick<NotebookRuntimeSettings, 'getSnapshot'> &
    Partial<Pick<NotebookRuntimeSettings, 'setEnvironmentEnabled'>>
  // Read fresh at every Agent-triggered creation boundary. Historical settings resolve to true;
  // a failed production read rejects creation rather than silently bypassing the user's policy.
  getAgentEnvironmentCreationEnabled?: () => Promise<boolean>
  // Discovers the interpreters available for a language (app-managed + user-own). Injectable so tests
  // don't spawn real interpreters; production defaults to environment-discovery over the runtime root.
  discoverRuntimes?: (language: NotebookLanguage) => Promise<DiscoveredInterpreter[]>
  // Locale used to pick the default region mirror when nothing is configured (see shared/mirror.ts).
  // Defaults to a non-CN locale so an omitted value never silently forces a CN mirror.
  locale?: string
  // Platform seam for path-layout decisions. Production uses process.platform; tests can verify that
  // a Windows-shaped string alone never activates Windows conda behavior on another platform.
  platform?: NodeJS.Platform
  // Stateless shell child-process port. The production adapter owns platform invocation, encoding,
  // environment projection, and timeout teardown; tests inject a fake without crossing IPC/shared.
  shellProcess?: NotebookShellProcess
  shellConcurrencyLimit?: number
  // Callback to fetch currently granted external folder roots. Production wires the
  // GrantedLocalRootsRepository; tests can inject an in-memory list or omit for empty-list default.
  getGrantedLocalRoots?: () => Promise<readonly GrantedLocalRoot[]>
  requestShellFolderAccess?: (
    request: ShellFolderAccessRequest
  ) => Promise<ShellFolderAccessOutcome>
  // Immutable shell capability selected before execution. Later switching creates a fresh service /
  // capability; an in-flight Run never re-reads Settings.
  shellRuntimeBinding?: ShellRuntimeBinding
  processSandbox?: NotebookProcessSandbox
  // Latency-probe deps for the fastest-mirror auto-selection, injectable so tests stay hermetic (the
  // real probe does live HEAD requests). Undefined in production → effectiveMirrorAsync's real probe.
  mirrorProbe?: ProbeDeps
  // Package installer, injectable so tests never spawn real micromamba/pip/R. Defaults to
  // package-manager's installPackages.
  installPackagesImpl?: (
    request: InstallRequest,
    deps?: Partial<InstallDeps>
  ) => Promise<InstallResult>
  micromambaRunner?: Pick<MicromambaRunner, 'resolve'>
  // Structured main-process diagnostics for package operations and interpreter probes. Injectable so
  // tests assert logging without initializing the rotating file sink.
  logger?: RuntimeDiagnosticLogger
  // Provisioner-backed named-environment manager for manageEnvironments. Injectable so tests use a
  // fake; the production instance (the DefaultRuntimeProvisioner) is wired after construction in
  // main/ipc.ts via setEnvironmentManager, mirroring the mcp/mirror resolvers.
  environmentManager?: NotebookEnvironmentManager
  // Included in exported notebook provenance. Tests may omit it.
  appVersion?: string
  // Save-dialog seam for notebook export tests. Production falls back to Electron's native dialog.
  saveIpynb?: (suggestedName: string, data: string) => Promise<ExportNotebookResult>
  // Save-directory seam for the "Download all" path. Production falls back to a directory picker
  // dialog and writes one file per data kernel under the user's chosen directory.
  saveIpynbAll?: (
    files: Array<{ kernel: 'python' | 'r'; name: string; data: string }>
  ) => Promise<ExportNotebookAllResult>
  translate?: NativeTranslator
  environmentStateTracker?: Pick<
    EnvironmentStateTracker,
    | 'prepareRun'
    | 'captureCompletedRun'
    | 'inspectPackages'
    | 'markPackageMutationDirty'
    | 'refreshAfterPackageMutation'
  >
  dependencyAnalyzer?: NotebookDependencyAnalyzerPort
  helperModuleCatalog?: NotebookHelperModuleCatalog
}

export type NotebookExecutionApproval = (request: {
  projectId?: string
  sessionId: string
  title: string
  rawInput: unknown
  signal?: AbortSignal
  permissionPrompts?: 'none'
}) => Promise<boolean>

export type NotebookRuntimeBindingApproval = (request: {
  projectId?: string
  sessionId: string
  title: string
  rawInput: unknown
  signal?: AbortSignal
  defaultManagedFirstBinding: boolean
  permissionPrompts?: 'none'
}) => Promise<boolean>

// The wire binding plus the interpreter override the executor needs. `resolvedInterpreter` is set only
// for an EXTERNAL binding (run the user's own interpreter directly); an app-managed binding leaves it
// undefined so the executor keeps its managed-prefix lookup and ensureDefaultEnvReady provisions the env.
type InternalRuntimeBinding = NotebookSessionRuntimeBinding
type RuntimeSession = NotebookSessionAggregate

const saveIpynbWithDialog = async (
  suggestedName: string,
  data: string,
  translate: NativeTranslator = englishNativeTranslator
): Promise<ExportNotebookResult> => {
  const dialog = desktopFileInteraction()
  const { canceled, filePath } = await dialog.chooseSavePath({
    defaultPath: join(runtimeMetadata().downloadsPath, suggestedName),
    title: translate('Export notebook'),
    filters: [{ name: translate('Jupyter Notebook'), extensions: ['ipynb'] }]
  })

  if (canceled || !filePath) return { saved: false }
  await publishUserFile(filePath, (temporaryPath) => writeFile(temporaryPath, data, 'utf8'))
  return { saved: true, filePath }
}

// Writes one .ipynb per data kernel under a user-picked directory. Used by the "Download all" path;
// the per-tab path (a single .ipynb) goes through `saveIpynbWithDialog` instead. The actual
// orchestration (directory picker, conflict check, partial-write cleanup) lives in save-ipynb-all
// so tests can exercise the real path with a mocked electron instead of bypassing via the seam.

// Resolves the on-disk locations of executable Notebook resources without depending on Electron
// (mirrors micromamba.ts's electron-free resolution). resources/** ships via electron-builder's
// asarUnpack, so a packaged build's scripts land beside app.asar under app.asar.unpacked rather
// than directly under the resources path. Existence-checked so a resolution mistake fails fast at
// startup instead of surfacing as an opaque spawn ENOENT.
const resolveNotebookResource = (envOverride: string | undefined, fileName: string): string => {
  if (envOverride) return envOverride

  // Plain-Node hosts (runtime certification, SDK consumers) configure no host entry; the
  // __dirname candidates below resolve the scripts directly instead of throwing.
  const resourcesPath = runtimeMetadataIfConfigured()?.resourcesPath
  const candidates = [
    // Packaged (asar): resources/** is unpacked next to app.asar under the resources path.
    resourcesPath && join(resourcesPath, 'app.asar.unpacked', 'resources', 'notebook', fileName),
    // Packaged without an asar (e.g. an unpacked --dir build).
    resourcesPath && join(resourcesPath, 'resources', 'notebook', fileName),
    // Dev: electron-vite bundles main into out/main, two levels below the repo root.
    join(__dirname, `../../resources/notebook/${fileName}`),
    // Dev/test: unbundled ts source keeps this file at src/main/notebook, three levels below root.
    join(__dirname, `../../../resources/notebook/${fileName}`)
  ].filter((candidate): candidate is string => Boolean(candidate))

  const resolved = candidates.find((candidate) => existsSync(candidate))

  if (!resolved) {
    // Surface the miss instead of silently handing the executor a path that only fails once the loop
    // actually tries to spawn.
    createLogger('notebook:runtime').error('could not resolve notebook resource', {
      fileName,
      candidateCount: candidates.length
    })
    return candidates[candidates.length - 1]
  }

  return resolved
}

// Resolves the exec-loop scripts the default executor spawns. Env overrides (OPEN_SCIENCE_PYTHON_LOOP
// / OPEN_SCIENCE_R_LOOP / OPEN_SCIENCE_REPL_LOOP) win for tests and dev, then the packaged/dev
// candidates above.
const resolveLoopScriptPaths = (): {
  pythonLoopPath: string
  rLoopPath: string
  replLoopPath: string
} => ({
  pythonLoopPath: resolveNotebookResource(process.env.OPEN_SCIENCE_PYTHON_LOOP, 'python_loop.py'),
  rLoopPath: resolveNotebookResource(process.env.OPEN_SCIENCE_R_LOOP, 'r_loop.R'),
  replLoopPath: resolveNotebookResource(process.env.OPEN_SCIENCE_REPL_LOOP, 'repl_loop.js')
})

// Builds the default (non-test) executor's options from the storage root (D-B4). The executor now
// derives each interpreter prefix per request (from request.runtimeRoot + the resolved env name), so
// this no longer pins a single pythonBin/rEnvPrefix. Kept as a pure function separate from
// `new NotebookKernelExecutor(...)` so tests can assert every resolved executable-resource path
// without spawning a real loop process.
const resolveDefaultExecutorOptions = (): NotebookKernelExecutorOptions => {
  const { pythonLoopPath, rLoopPath, replLoopPath } = resolveLoopScriptPaths()

  return {
    pythonLoopPath,
    rLoopPath,
    replLoopPath,
    processHostPath: resolveNotebookResource(undefined, 'kernel_process_host.js')
  }
}

const projectNotebookMemoryPolicyState = (
  state: import('./memory-policy').MemoryPolicyObservation
): NotebookMemoryPolicyState => ({
  status: state.status,
  reason: state.reason.code,
  remainingThresholdRatio: state.reason.remainingThresholdRatio,
  detail: state.reason.detail,
  ...(state.reason.diagnostic ? { diagnostic: state.reason.diagnostic } : {}),
  source: state.source,
  executionScope: state.executionScope,
  checkedAt: Date.now(),
  sampleAgeMs: state.sampleAgeMs,
  retryAfterMs: state.reason.retryAfterMs,
  recoveryRemainingMs: state.reason.recoveryRemainingMs,
  limitingCgroupPath: state.reason.constraintPath,
  cgroupConstraints: state.facts?.cgroup?.constraints,
  pressureLevel: state.facts?.pressureLevel,
  availableBytes: state.facts?.availableBytes,
  totalBytes: state.facts?.totalBytes,
  committedBytes: state.facts?.committedBytes,
  commitLimitBytes: state.facts?.commitLimitBytes
})

// Coordinates notebook cells, shared interpreters, persisted run history, and UI notifications.
class NotebookRuntimeService {
  private readonly executionIntents = new NotebookExecutionIntentOwner((refusal) =>
    this.options.callbacks?.onExecutionRefused?.(refusal)
  )
  private readonly resourceReleases: NotebookResourceReleaseOwner

  createExecutionIntent(scope: NotebookExecutionIntentScope): NotebookExecutionIntent {
    return this.executionIntents.create(scope)
  }

  currentExecutionIntent(scope: NotebookExecutionIntentScope): NotebookExecutionIntent | undefined {
    return this.executionIntents.current(scope)
  }

  bindExecutionIntent(scope: NotebookExecutionIntentScope, intent: NotebookExecutionIntent): void {
    this.executionIntents.bind(scope, intent)
  }

  adoptExecutionIntentScope(scope: NotebookExecutionIntentScope, sessionId: string): void {
    this.executionIntents.adopt(scope, sessionId)
  }

  finishPendingRunDeletion(scope: {
    projectId?: string
    sessionIds?: readonly string[]
  }): Promise<void> {
    return this.repository.finishPendingRunDeletion(scope)
  }

  forgetDeletedExecutionIntents(deletion: NotebookExecutionIntentDeletion): void {
    this.executionIntents.forgetDeleted(deletion)
  }

  rememberExecutionIntent(
    scope: NotebookExecutionOriginScope,
    promptId: string,
    intent: NotebookExecutionIntent
  ): void {
    this.executionIntents.remember(scope, promptId, intent)
  }

  resolveExecutionIntent(
    scope: NotebookExecutionIntentScope,
    promptId: string
  ): NotebookExecutionIntent | undefined {
    return this.executionIntents.resolve(scope, promptId)
  }

  refusedExecutionIntent(
    scope: NotebookExecutionIntentScope,
    refusalId: string
  ): NotebookExecutionIntent | undefined {
    return this.executionIntents.refused(scope, refusalId)
  }

  blockExecutionIntents(
    scope: NotebookExecutionIntentScope,
    reason = 'manual-release'
  ): readonly NotebookExecutionContinuation[] {
    return this.executionIntents.block(scope, reason)
  }

  private memoryPolicyPromise?: Promise<NotebookMemoryPolicyPort>
  private memoryPolicyUnsubscribe?: () => void
  private memoryPolicyActive = false
  private memoryPolicyDisposed = false
  getMemoryPolicy(): Promise<NotebookMemoryPolicyPort> {
    return (this.memoryPolicyPromise ??= (
      this.options.memoryPolicy
        ? Promise.resolve(this.options.memoryPolicy)
        : createNotebookMemoryPolicy(this.options.configRoot, this.options.platform)
    ).then((policy) => {
      this.memoryPolicyUnsubscribe = policy.subscribe?.((state) => {
        this.idleReclamation?.refresh()
        this.options.callbacks?.onMemoryPolicyChanged?.(state, this.memoryPolicyActive)
      })
      policy.setActive?.(this.memoryPolicyActive && !this.memoryPolicyDisposed)
      return policy
    }))
  }

  async getMemoryPolicyState(
    request: NotebookMemoryPolicyStateRequest
  ): Promise<NotebookMemoryPolicyState> {
    const { executionScope } = request
    const guestPolicy =
      executionScope === undefined ? undefined : this.shellProcess.memoryPolicy?.(executionScope)
    const policy = guestPolicy ?? (await this.getMemoryPolicy())
    const scopeMismatch = 'The visible memory check no longer matches the current execution domain.'
    // UI input cannot create sampler domains or silently substitute a host sample for WSL.
    if (
      executionScope !== undefined &&
      !guestPolicy &&
      !policy.matchesDefaultScope?.(executionScope)
    ) {
      throw new Error(scopeMismatch)
    }
    const state = await policy.getState()
    if (
      executionScope !== undefined &&
      (executionScope !== state.executionScope ||
        (guestPolicy && this.shellProcess.memoryPolicy?.(executionScope) !== guestPolicy))
    ) {
      throw new Error(scopeMismatch)
    }
    return projectNotebookMemoryPolicyState(state)
  }

  private updateMemoryPolicyActivity(active: boolean): void {
    if (this.memoryPolicyActive === active || this.memoryPolicyDisposed) return
    this.memoryPolicyActive = active
    void this.getMemoryPolicy()
      .then((policy) => {
        if (this.memoryPolicyDisposed) return
        policy.setActive?.(this.memoryPolicyActive)
        // Stopping polling must also clear resource-dependent notices. Do not
        // misrepresent resource release as recovery of system memory pressure.
        if (!this.memoryPolicyActive)
          this.options.callbacks?.onMemoryPolicyChanged?.(policy.currentState(), false)
      })
      .catch((error) =>
        this.runtimeLogger.error(
          'Notebook memory policy could not observe resources',
          errorLogFields(error)
        )
      )
  }

  private notifyMemoryPolicyRejected(
    context: NotebookMemoryRejectionContext,
    state: import('./memory-policy').MemoryPolicyObservation
  ): void {
    // A rejected call ends independently; the existing serial idle owner may run afterward.
    if (state.status === 'pressured') this.idleReclamation.refresh()
    this.options.callbacks?.onMemoryPolicyRejected?.(context, state)
  }

  createExecutionAdmission(
    signal?: AbortSignal,
    executionScope?: string,
    context?: NotebookMemoryRejectionContext,
    intent?: NotebookExecutionIntent
  ): NotebookExecutionAdmission {
    return createNotebookExecutionAdmission({
      policy: () => this.getMemoryPolicy(),
      signal,
      executionScope,
      assertHostCurrent: () => intent?.assertExecutable(),
      onRejected: (state, recheck) => {
        const refusalId = intent?.block(state.status, {
          recheckMemory: recheck,
          errorCategory: state.reason.code
        })
        if (context)
          this.notifyMemoryPolicyRejected(
            {
              ...context,
              ...(refusalId ? { refusalId, messageBranchId: intent?.scope.messageBranchId } : {})
            },
            state
          )
      }
    })
  }

  private shellMemoryScope(request: ExecuteShellRequest): string | undefined {
    const binding =
      request.shellRuntime ??
      this.options.shellRuntimeBinding ??
      defaultShellRuntimeBinding(this.options.platform)
    return binding.kind === 'wsl2-bash' ? 'windows:host' : undefined
  }

  private async admitExecutionRequest<
    T extends NotebookSessionRequest & {
      source?: string
      inputKind?: string
      language?: NotebookLanguage
      cellId?: string
    }
  >(request: T, signal?: AbortSignal, executionScope?: string): Promise<T> {
    if (notebookExecutionAdmission(request)) return request
    const intent = notebookExecutionIntent(request)
    intent?.assertExecutable()
    if (intent)
      this.executionIntents.register(
        {
          projectId: resolveProjectId(request, this.options.projectId),
          sessionId: request.sessionId
        },
        intent
      )
    // Snapshot the actual host-owned live object before the first await. Historical statuses and
    // caller-provided epochs never authorize an explicit terminal to cold-start a replacement.
    let terminalTarget: string | undefined
    let assertHostCurrent:
      ((boundary: import('./execution-admission').NotebookExecutionBoundary) => void) | undefined
    if (request.source === 'user' && request.inputKind === 'terminal') {
      const lane = this.sessionLifecycle.laneForRequest(request)
      const session = this.sessions.get(lane)
      const language =
        request.language ??
        (request.cellId ? session?.cellView(request.cellId).language : undefined) ??
        'python'
      const binding = session?.runtimeBinding(language)
      const key = dataProcessKey(language, binding?.envName)
      terminalTarget = key
      const identity = session?.idleProcesses().find((proc) => proc.processKey === key)?.identity
      assertHostCurrent = (boundary) => {
        if (
          boundary === 'create' ||
          !identity ||
          this.sessions.get(lane) !== session ||
          session?.runtimeBinding(language)?.runtimeId !== binding?.runtimeId ||
          !session
            ?.idleProcesses()
            .some((proc) => proc.processKey === key && proc.identity === identity)
        ) {
          throw new NotebookExecutionAdmissionError(
            'NOTEBOOK_TERMINAL_KERNEL_UNAVAILABLE',
            'The terminal kernel is no longer running. Execution was not started. Ask the Agent to start the Notebook kernel before retrying.'
          )
        }
      }
    }
    const assertUserCurrent =
      request.source === 'user' && request.inputKind === 'terminal'
        ? notebookUserOperation(request)?.assertCurrent
        : intent?.consumeUserMemoryRecheck()
    return this.sessionLifecycle.runProjectOperation(request, async (deletionSignal) => {
      const admission = createNotebookExecutionAdmission({
        policy: () => this.getMemoryPolicy(),
        signal: signal ? AbortSignal.any([signal, deletionSignal]) : deletionSignal,
        executionScope,
        force: Boolean(assertUserCurrent),
        assertHostCurrent: (boundary) => {
          assertUserCurrent?.()
          intent?.assertExecutable()
          assertHostCurrent?.(boundary)
        },
        onRejected: (state, recheck) => {
          const refusalId = intent?.block(state.status, {
            recheckMemory: recheck,
            errorCategory: state.reason.code
          })
          this.notifyMemoryPolicyRejected(
            {
              projectId: resolveProjectId(request, this.options.projectId),
              sessionId: request.sessionId,
              workspaceCwd: request.workspaceCwd,
              source: request.source,
              inputKind: request.inputKind,
              terminalTarget,
              ...(refusalId ? { refusalId, messageBranchId: intent?.scope.messageBranchId } : {})
            },
            state
          )
        }
      })
      await admission.prepare('submit')
      admission.assertCurrent('submit')
      return withNotebookExecutionAdmission(request, admission)
    })
  }
  private executionApproval: NotebookExecutionApproval | undefined
  private pendingNotebookReviews:
    ((sessionId: string) => readonly PendingNotebookReview[]) | undefined
  private runtimeBindingApproval: NotebookRuntimeBindingApproval | undefined
  private readonly runtimeBindingPermissionPolicies = new WeakMap<AbortSignal, 'none'>()

  setExecutionApproval(
    approve: NotebookExecutionApproval,
    pendingNotebookReviews?: (sessionId: string) => readonly PendingNotebookReview[]
  ): void {
    this.executionApproval = approve
    this.pendingNotebookReviews = pendingNotebookReviews
  }

  setRuntimeBindingApproval(approve: NotebookRuntimeBindingApproval): void {
    this.runtimeBindingApproval = approve
  }

  // Read-only classification for authenticated outer-tool admission. The binding boundary repeats
  // this decision; a correlated handoff requires it still to be valid when the actual call arrives.
  async canOwnRuntimeBindingDecision(
    request: NotebookSessionRequest & { language: NotebookLanguage; runtimeId: string }
  ): Promise<boolean> {
    if (!this.runtimeBindingApproval) return false
    try {
      return await this.sessionLifecycle.runProjectOperation(request, async () => {
        const lane = this.sessionLifecycle.laneForRequest(request)
        const target = await this.runtimeBindingOwner.resolveBindingTarget(
          request.language,
          request.runtimeId
        )
        if (!target.runnable || target.binding.status !== 'active') return false
        const session = this.sessions.get(lane)
        const existing = session?.runtimeBinding(request.language)
        if (existing) return this.runtimeBindingOwner.sameTarget(existing, target.binding)
        if (session) return target.readyDefault
        const document = await this.repository.findExisting(
          notebookLaneScope(lane).projectId,
          request.sessionId,
          lane
        )
        const persisted = document?.runtimeBindings?.[request.language]
        if (persisted) {
          // The resolver reconstructs envName and interpreter arguments from trusted discovery.
          return (
            (persisted.status ?? 'active') === 'active' &&
            persisted.runtimeId === target.binding.runtimeId &&
            persisted.language === target.binding.language &&
            persisted.source === target.binding.source &&
            persisted.provenance === target.binding.provenance &&
            persisted.interpreterPath === target.binding.interpreterPath
          )
        }
        return target.readyDefault
      })
    } catch {
      return false
    }
  }

  private async reviewRuntimeBinding(
    session: RuntimeSession,
    language: NotebookLanguage,
    binding: NotebookSessionRuntimeBinding,
    operation: 'bind' | 'switch',
    signal?: AbortSignal,
    {
      requireHostDecision = false,
      requireRunnable = false,
      permissionPrompts,
      provenanceContext
    }: {
      requireHostDecision?: boolean
      requireRunnable?: boolean
      permissionPrompts?: 'none'
      provenanceContext?: NotebookSessionRequest['provenanceContext']
    } = {}
  ): Promise<void> {
    signal?.throwIfAborted()
    const target = await this.runtimeBindingOwner.resolveBindingTarget(language, binding.runtimeId)
    signal?.throwIfAborted()
    if (requireRunnable && (!target.runnable || target.binding.status !== 'active'))
      throw new Error(
        'The selected Notebook runtime is not ready. Recheck this language and exact runtime before starting research.'
      )
    if (!this.runtimeBindingOwner.sameTarget(binding, target.binding)) {
      throw new Error(
        'The selected Notebook runtime changed before approval. Select an enabled runtime again.'
      )
    }
    const current = session.runtimeBinding(language)
    const defaultManagedFirstBinding = operation === 'bind' && !current && target.readyDefault
    const validReuse =
      operation === 'bind' &&
      current &&
      target.runnable &&
      this.runtimeBindingOwner.sameTarget(current, target.binding)
    if (
      requireHostDecision &&
      (!this.runtimeBindingApproval || (!defaultManagedFirstBinding && !validReuse))
    ) {
      throw new Error(
        'The selected Notebook runtime is no longer eligible for host binding admission. Select an enabled runtime again.'
      )
    }
    if (
      this.runtimeBindingApproval &&
      operation === 'bind' &&
      !current &&
      binding.provenance === 'app-managed' &&
      binding.envName === this.defaultEnvNameFor(language) &&
      !target.readyDefault
    ) {
      throw new Error(
        'The app-managed default Notebook runtime is not ready. Recheck runtimes before binding it.'
      )
    }
    let approval: NotebookExecutionApproval | NotebookRuntimeBindingApproval | undefined
    if (defaultManagedFirstBinding && this.runtimeBindingApproval) {
      approval = this.runtimeBindingApproval
    } else if (this.executionApproval) {
      const { runtimes } = await this.runtimeBindingOwner.list(session, language)
      const multiple =
        runtimes.filter((runtime) => runtime.language === language && runtime.runnable).length > 1
      if ((current && current.runtimeId !== binding.runtimeId) || (!current && multiple)) {
        approval = this.executionApproval
      }
    }
    signal?.throwIfAborted()
    if (!approval) return
    if (!this.runtimeBindingApproval && permissionPrompts === 'none') {
      throw new Error(
        'Notebook runtime selection declined: this operation requires an interactive decision.'
      )
    }
    const pending = approval({
      projectId: session.projectId,
      sessionId: session.sessionId,
      title: (this.options.translate ?? englishNativeTranslator)(
        'Confirm Notebook kernel and environment'
      ),
      rawInput: {
        notebookRuntimeSelection: {
          language,
          runtimeId: binding.runtimeId,
          label: binding.label,
          interpreterPath: binding.interpreterPath,
          previousRuntimeId: current?.runtimeId,
          previousLabel: current?.label,
          ...(provenanceContext
            ? {
                projectId: session.projectId,
                promptMessageId: provenanceContext.promptMessageId,
                messageBranchId: provenanceContext.messageBranchId
              }
            : {})
        }
      },
      signal,
      defaultManagedFirstBinding,
      permissionPrompts
    })
    const approved = await this.awaitRuntimeBindingApproval(pending, signal)
    signal?.throwIfAborted()
    if (!approved) throw new Error('Notebook runtime selection declined.')
    const refreshed = await this.runtimeBindingOwner.resolveBindingTarget(
      language,
      binding.runtimeId
    )
    signal?.throwIfAborted()
    if (
      !refreshed.runnable ||
      !this.runtimeBindingOwner.sameTarget(binding, refreshed.binding) ||
      (defaultManagedFirstBinding && !refreshed.readyDefault)
    ) {
      throw new Error(
        'The selected Notebook runtime changed while approval was pending. Select an enabled runtime again.'
      )
    }
  }

  private async awaitRuntimeBindingApproval(
    pending: Promise<boolean>,
    signal?: AbortSignal
  ): Promise<boolean> {
    if (!signal) return pending
    let abort!: () => void
    try {
      return await new Promise<boolean>((resolve, reject) => {
        abort = () => reject(signal.reason)
        signal.addEventListener('abort', abort, { once: true })
        pending.then(resolve, reject)
        if (signal.aborted) abort()
      })
    } finally {
      signal.removeEventListener('abort', abort)
    }
  }

  private runtimeSelectionExecutionSignal(
    request: NotebookSessionRequest,
    signals: AbortSignal[]
  ): AbortSignal {
    const signal = AbortSignal.any(signals)
    const policy = readTrustedNotebookBindingPermissionPrompts(request)
    if (policy) this.runtimeBindingPermissionPolicies.set(signal, policy)
    return signal
  }

  private async prepareRuntimeSelection(
    session: RuntimeSession,
    language: NotebookLanguage,
    request: RunNotebookCellRequest,
    signal?: AbortSignal
  ): Promise<void> {
    if (
      (!this.executionApproval && !this.runtimeBindingApproval) ||
      session.runtimeBinding(language)
    )
      return
    await this.runtimeBindingOwner.runWrite(notebookLaneKey(session.lane), async () => {
      if (session.runtimeBinding(language)) return
      const { runtimes } = await this.runtimeBindingOwner.list(session, language)
      const candidates = runtimes.filter(
        (runtime) => runtime.language === language && runtime.runnable
      )
      let selected = candidates.length === 1 ? candidates[0] : undefined
      for (const candidate of candidates) {
        if (candidate.provenance !== 'app-managed') continue
        const target = await this.runtimeBindingOwner.resolveBindingTarget(
          language,
          candidate.runtimeId
        )
        if (target.readyDefault) {
          selected = candidate
          break
        }
      }
      signal?.throwIfAborted()
      if (!selected && candidates.length > 1) {
        throw new Error(
          `Several ${language} environments are enabled. Choose the kernel/environment with list_notebook_runtimes and notebook_bind_runtime before executing code.`
        )
      }
      // Prefer the verified app-managed default even when other runtimes are enabled. Binding uses
      // the same host-owned decision as explicit selection, including Ask's one-shot prompt. With
      // no candidates, retain the existing provisioning policy.
      if (selected) {
        const result = await this.runtimeBindingOwner.bind(
          session,
          language,
          selected.runtimeId,
          (binding) =>
            this.reviewRuntimeBinding(session, language, binding, 'bind', signal, {
              permissionPrompts: signal
                ? this.runtimeBindingPermissionPolicies.get(signal)
                : undefined,
              provenanceContext: request.provenanceContext
            }),
          () => signal?.throwIfAborted()
        )
        if ('error' in result) throw new Error(result.error)
        this.sessionLifecycle.notifyChanged(session)
      }
    })
  }

  private async reviewCode(
    session: RuntimeSession,
    run: NotebookRunRecord,
    context: NotebookSourceFileAccessContext | undefined,
    signal?: AbortSignal,
    permissionPrompts?: 'none'
  ): Promise<void> {
    if (!this.executionApproval || (run.source === 'user' && !run.promptMessageId)) return
    signal?.throwIfAborted()
    const history = run.kernelEpochId
      ? await this.repository.readLaneAnalysisRuns(
          session.projectId,
          session.sessionId,
          session.lane
        )
      : []
    const previousSources = history
      .filter(
        (previous) =>
          previous.runId !== run.runId &&
          previous.kernelEpochId === run.kernelEpochId &&
          previous.executionStarted !== false &&
          (previous.kernelDispatched === true || previous.status === 'completed') &&
          // A soft cancellation can preserve assignments in the live kernel, like a timeout.
          ['completed', 'failed', 'timeout', 'cancelled'].includes(previous.status)
      )
      .map((previous) => ({
        script: previous.script,
        incomplete: previous.status !== 'completed'
      }))
    const shellRuntime = run.shellRuntime
    const risks: NotebookCodeRisk[] =
      shellRuntime?.kind === 'powershell'
        ? await analyzePowerShellCodeRisk(
            run.script,
            (source, signal) =>
              parsePowerShellSearchCommands(source, signal, shellRuntime.version, true),
            signal,
            run.cwdBefore
          )
        : await analyzeNotebookCodeRiskOffMainThread(
            run.kernelKind,
            run.script,
            {
              staticStrings: [],
              staticCollections: [],
              localFileWrappers: [],
              ...context,
              workingDirectory: run.cwdBefore
            },
            previousSources,
            signal
          )
    signal?.throwIfAborted()
    if (!risks.length) return
    const approved = await this.executionApproval({
      projectId: session.projectId,
      sessionId: session.sessionId,
      title: (this.options.translate ?? englishNativeTranslator)(
        'Review potentially destructive code'
      ),
      rawInput: {
        code: run.script,
        notebookCodeRisk: {
          runId: run.runId,
          language: run.kernelKind,
          projectId: session.projectId,
          promptMessageId: run.promptMessageId,
          messageBranchId: run.messageBranchId,
          ...(run.shellRuntime?.kind === 'powershell'
            ? { shellRuntime: { kind: 'powershell' } }
            : {}),
          environment: run.environment,
          runtimeId: run.runtimeId,
          cwd: run.cwdBefore,
          risks
        }
      },
      signal,
      permissionPrompts
    })
    signal?.throwIfAborted()
    if (!approved)
      throw new Error('Notebook execution declined: this code requires one-time approval.')
  }
  private readonly repository: NotebookRunRepository
  private readonly exportReader: NotebookExportReader
  private readonly runTerminalization: NotebookRunTerminalizationOwner
  private readonly executionOwner: NotebookExecutionOwner
  private readonly shellProcessOwnership: ShellProcessOwnershipRegistry
  private readonly helperModules: NotebookHelperModuleHost
  private readonly dependencyAnalyzer: NotebookDependencyAnalyzerPort
  private readonly dataExecutionAdmission: NotebookDataExecutionAdmissionOwner
  private readonly packageOperations: NotebookPackageOperations
  private readonly repairPolicy: NotebookRuntimeRepairPolicy
  private readonly runtimeRepair: NotebookRuntimeRepairOwner
  private readonly sessions: NotebookSessionRegistry<RuntimeSession>
  private readonly sessionReadModel: NotebookSessionReadModel<RuntimeSession>
  private readonly sessionLifecycle: NotebookSessionLifecycleOwner
  // Owns process-global operation admission, provisioning progress, restart recommendations,
  // revocation drains, repair blocks, and installer diagnostics. The service remains the compatibility
  // facade and chooses which execution/package path enters each environment operation.
  private readonly environmentOperations: NotebookEnvironmentOperations
  private readonly environmentManagement: NotebookEnvironmentManagementOwner
  private mcpRpcConnectionResolver:
    ((binding: McpRpcConnectionBinding) => Promise<McpRpcConnection>) | undefined
  private readonly runtimeEnablementResolver:
    ((language: NotebookLanguage) => Promise<RuntimeEnablement | undefined>) | undefined
  private readonly agentEnvironmentCreationEnabled: () => Promise<boolean>
  private readonly runtimeBindingOwner: NotebookRuntimeBindingOwner
  private readonly recoveryCoordinator: NotebookRecoveryCoordinator
  private readonly kernelProcessLifecycle: KernelProcessLifecycleOwner
  private readonly runtimeLogger: RuntimeDiagnosticLogger
  private readonly environmentStateTracker: Pick<
    EnvironmentStateTracker,
    | 'prepareRun'
    | 'captureCompletedRun'
    | 'inspectPackages'
    | 'markPackageMutationDirty'
    | 'refreshAfterPackageMutation'
  >
  private disposalPromise: Promise<{ reaped: boolean }> | undefined
  private readonly idleReclamation: NotebookIdleReclamation
  private readonly processMonitor = new NotebookProcessMonitor(() => this.monitoredInterpreters())
  private readonly shellProcess: NotebookShellProcess
  private environmentStartupBarrier: Promise<void> = Promise.resolve()
  private runLifecycleRecovery: Promise<void> | undefined
  private runLifecycleRecoveryFailed = false
  private kernelProcessRecoveryTail: Promise<void> = Promise.resolve()
  private readonly scheduledKernelProcessRecoveries = new Map<string | undefined, Promise<void>>()
  private kernelProcessRecoveryRunning = false
  private kernelProcessRecoveryPauses = 0
  private kernelProcessRecoveryDisposed = false
  private readonly backgroundRuns = new Map<
    string,
    {
      controller: AbortController
      completion: Promise<unknown>
      activity: NotebookProjectBackgroundRunActivity
    }
  >()
  private readonly deferredBackgroundShellDeliveryRunIds = new Set<string>()
  private readonly deferredBackgroundShellTerminals = new Map<string, BackgroundResultSourceRef>()
  private readonly pythonRBackgroundExecutionEnabled: boolean
  private readonly replBackgroundExecutionEnabled: boolean
  private readonly shellBackgroundExecutionEnabled: boolean

  constructor(private readonly options: NotebookRuntimeServiceOptions) {
    this.pythonRBackgroundExecutionEnabled =
      options.pythonRBackgroundExecutionEnabled ??
      options.backgroundExecutionEnabled ??
      backgroundExecutionEnabledByDefault(process.env.OPEN_SCIENCE_PYTHON_R_BACKGROUND_EXECUTION)
    this.replBackgroundExecutionEnabled =
      options.replBackgroundExecutionEnabled ??
      options.backgroundExecutionEnabled ??
      backgroundExecutionEnabledByDefault(process.env.OPEN_SCIENCE_REPL_BACKGROUND_EXECUTION)
    this.shellBackgroundExecutionEnabled =
      options.shellBackgroundExecutionEnabled ??
      options.backgroundExecutionEnabled ??
      backgroundExecutionEnabledByDefault(process.env.OPEN_SCIENCE_SHELL_BACKGROUND_EXECUTION)
    const defaultProjectId = resolveProjectId(options)
    this.repository = options.repository ?? new NotebookRunRepository(options.dataRoot)
    this.exportReader = new NotebookExportReader({
      repository: this.repository,
      defaultProjectId,
      appVersion: options.appVersion
    })
    this.sessions = new NotebookSessionRegistry({
      beforeTeardown: async () => {
        await this.environmentOperations.waitForRevocationDrains().catch(() => undefined)
        await this.runtimeBindingOwner.waitForWrites()
      }
    })
    const runtimeRoot = getRuntimeRoot(options.dataRoot)
    this.runtimeLogger = options.logger ?? createLogger('notebook:runtime')
    this.kernelProcessLifecycle = new KernelProcessLifecycleOwner({
      storageRoot: options.dataRoot,
      platform: options.platform,
      onRecoveryDeferred: (diagnostic) =>
        this.runtimeLogger.warn('Notebook kernel process recovery deferred', diagnostic)
    })
    const workingCache = managedNotebookWorkingCache(options.platform, !options.installPackagesImpl)
    this.repairPolicy = new NotebookRuntimeRepairPolicy(runtimeRoot)
    this.recoveryCoordinator = new NotebookRecoveryCoordinator(runtimeRoot, this.repairPolicy, {
      ...workingCache,
      packArchiveRemoval: { remove: removeAnchoredFile, recover: recoverAnchoredRemoval },
      verifyExecutable,
      hasUnreapedKernelProcesses: (environment) => this.hasUnreapedKernelProcesses(environment),
      platform: options.platform
    })
    this.mcpRpcConnectionResolver = options.getMcpRpcConnection
    const runtimeSettings = options.notebookRuntimeSettings ?? EMPTY_NOTEBOOK_RUNTIME_SETTINGS
    this.runtimeEnablementResolver = async (language) =>
      (await runtimeSettings.getSnapshot(language)).runtimeEnablement
    this.agentEnvironmentCreationEnabled =
      options.getAgentEnvironmentCreationEnabled ?? (() => Promise.resolve(true))
    this.runtimeBindingOwner = new NotebookRuntimeBindingOwner({
      dataRoot: options.dataRoot,
      repository: this.repository,
      runtimeSettings,
      repairPolicy: this.repairPolicy,
      discoverRuntimes: options.discoverRuntimes,
      acquireEnvironmentBindingLease: (environment) =>
        this.environmentOperations.acquireBindingLease(environment),
      waitForEnvironmentStartup: () => this.environmentStartupBarrier,
      platform: options.platform
    })
    this.dependencyAnalyzer =
      options.dependencyAnalyzer ??
      createNotebookDependencyAnalyzer({
        storageRoot: options.dataRoot,
        repository: this.repository,
        analyzeSource: analyzeNotebookSourceOffMainThread,
        resolveInterpreter: (run) =>
          run.runtimeId && (run.kernelKind === 'python' || run.kernelKind === 'r')
            ? this.runtimeBindingOwner.dependencyInterpreter(run.kernelKind, run.runtimeId)
            : Promise.resolve(undefined)
      })
    this.environmentOperations = new NotebookEnvironmentOperations({
      recovery: this.recoveryCoordinator,
      bindings: this.runtimeBindingOwner,
      sessions: () => this.sessions.values(),
      clearKernelTermination: (session, processKey) =>
        this.sessionLifecycle.clearPersistedKernelTermination(
          session as RuntimeSession,
          processKey
        ),
      notifyChanged: (session) => this.sessionLifecycle.notifyChanged(session as RuntimeSession),
      logger: this.runtimeLogger
    })
    this.sessionReadModel = new NotebookSessionReadModel({
      storageRoot: options.dataRoot,
      defaultProjectId,
      repository: this.repository,
      dependencyAnalyzer: this.dependencyAnalyzer,
      findSession: (projectId, sessionId) =>
        this.sessions.get(this.sessionLifecycle.rootLane(sessionId, projectId)),
      runtimeBindings: (session) => this.runtimeBindingOwner.snapshot(session),
      runtimeEnvironment: (session, language) => this.resolveRunEnv(session, language),
      isRestartRecommended: (processKey, session) =>
        this.environmentOperations.isRestartRecommended(
          processKey,
          this.restartRecommendationScope(session, processKey)
        )
    })
    this.sessionLifecycle = new NotebookSessionLifecycleOwner({
      isSessionBusy: options.isSessionBusy,
      observeSession: (sessionId) => this.idleReclamation.observeSession(sessionId),
      onActivityChanged: (sessionId) =>
        sessionId
          ? this.idleReclamation?.activityChanged(sessionId)
          : this.idleReclamation?.refresh(),
      admitSessionWork: options.admitSessionWork,
      storageRoot: options.dataRoot,
      defaultProjectId,
      repository: this.repository,
      sessions: this.sessions,
      runtimeBindings: this.runtimeBindingOwner,
      shellExecution: {
        fenceShellRuns: (scope) => this.executionOwner.fenceShellRuns(scope),
        cancelShellRuns: (scope, reason) => this.executionOwner.cancelShellRuns(scope, reason)
      },
      waitForRevocationDrains: () => this.environmentOperations.waitForRevocationDrains(),
      ensureProcessRecovery: async (laneKey) => {
        this.scheduleKernelProcessRecovery(laneKey)
      },
      processLifecycle: this.kernelProcessLifecycle,
      executorFactory: options.executorFactory,
      defaultExecutorOptions: () => ({
        ...resolveDefaultExecutorOptions(),
        analyzeSourceFileAccess: analyzeNotebookSourceFileAccessOffMainThread,
        ...(options.processSandbox ? { processSandbox: options.processSandbox } : {})
      }),
      platform: options.platform,
      callbacks: options.callbacks,
      toSessionReference: (session) => this.sessionReadModel.toSessionReference(session),
      finalizeKernelEpochs: async (request) => {
        try {
          await this.dependencyAnalyzer.finalizeEpochs?.(request)
        } catch (error) {
          this.runtimeLogger.error('Notebook dependency epoch finalization failed', {
            ...errorLogFields(error),
            projectId: request.projectId,
            sessionId: request.sessionId,
            kernelEpochIds: request.kernelEpochIds
          })
        }
      },
      onKernelStatusPersistenceFailure: ({ operation, lane, kind, env, error }) => {
        const message = 'notebook kernel lifecycle persistence failed'
        const fields = {
          ...errorLogFields(error),
          operation,
          lane: notebookLaneKey(lane),
          kind,
          environment: env
        }
        this.runtimeLogger.error(message, fields)
      }
    })
    this.runtimeRepair = new NotebookRuntimeRepairOwner({
      runtimeRoot,
      policy: this.repairPolicy,
      bindings: this.runtimeBindingOwner,
      environmentOperations: this.environmentOperations,
      sessions: () => this.sessions.values(),
      isCurrentSession: (session) => this.sessions.get(session.lane) === session,
      clearKernelTermination: (session, processKey) =>
        this.sessionLifecycle.clearPersistedKernelTermination(session, processKey),
      notifyChanged: (session) => this.sessionLifecycle.notifyChanged(session)
    })
    this.environmentManagement = new NotebookEnvironmentManagementOwner({
      runtimeRoot,
      manager: options.environmentManager,
      sessions: () => this.sessions.values(),
      ensureRecovered: () => this.ensureRecovered(),
      assertPrefixRecoverable: (prefix) => this.assertPrefixRecoverable(prefix),
      hasUnreapedKernelProcesses: (environment) => this.hasUnreapedKernelProcesses(environment),
      environmentOperations: this.environmentOperations,
      runtimeRepair: this.runtimeRepair,
      isAgentEnvironmentCreationEnabled: this.agentEnvironmentCreationEnabled,
      invalidateDiscovery: (language) => this.runtimeBindingOwner.invalidateDiscovery(language)
    })
    this.environmentStateTracker =
      options.environmentStateTracker ??
      new EnvironmentStateTracker({
        dataRoot: options.dataRoot,
        platform: options.platform,
        resolveMicromamba: async () =>
          options.micromambaRunner
            ? options.micromambaRunner.resolve()
            : resolveMicromamba({ platform: options.platform, runtimeRoot }),
        logger: this.runtimeLogger
      })
    this.packageOperations = new NotebookPackageOperations({
      storageRoot: options.dataRoot,
      runtimeRoot,
      locale: options.locale ?? DEFAULT_LOCALE,
      mirrorProbe: options.mirrorProbe,
      resolvePackageMirror: options.getPackageMirror,
      ensureRecovered: (laneKey) => this.ensureRecovered(laneKey),
      hasUnsettledKernelCleanup: (environment) => this.hasUnsettledKernelCleanup(environment),
      loadSession: (request) => this.sessionLifecycle.ensure(request),
      findSession: (sessionId) => this.sessions.get(this.sessionLifecycle.rootLane(sessionId)),
      sessions: () => this.sessions.values(),
      notifyChanged: (session) => this.sessionLifecycle.notifyChanged(session),
      resolveRuntimeEnablement: (language) => this.resolveRuntimeEnablement(language),
      isDefaultEnvironmentDisabled: (language, candidateRuntimeRoot) =>
        this.isDefaultEnvDisabled(language, candidateRuntimeRoot),
      isAgentEnvironmentCreationEnabled: this.agentEnvironmentCreationEnabled,
      repairPolicy: this.repairPolicy,
      runtimeRepair: this.runtimeRepair,
      environmentOperations: this.environmentOperations,
      recovery: this.recoveryCoordinator,
      environmentStateTracker: this.environmentStateTracker,
      invalidateDiscovery: (language) => this.runtimeBindingOwner.invalidateDiscovery(language),
      installPackages: options.installPackagesImpl ?? installEnvironmentPackages,
      ...(options.processSandbox
        ? {
            packageSpawn: (target, mirror) =>
              sandboxedPackageSpawn({
                processSandbox: options.processSandbox!,
                request: target.request,
                mirror,
                runtimeRoot,
                storageRoot: options.dataRoot,
                getGrantedLocalRoots: options.getGrantedLocalRoots,
                interpreter: target.interpreter
              })
          }
        : {}),
      micromambaRunner: options.micromambaRunner,
      ...workingCache,
      createEnvironmentCaptureTarget: (...args) => this.environmentCaptureTarget(...args)
    })
    this.dataExecutionAdmission = new NotebookDataExecutionAdmissionOwner({
      runtimeRoot: getRuntimeRoot(options.dataRoot),
      environmentOperations: this.environmentOperations,
      recovery: this.recoveryCoordinator,
      ensureRecovered: (laneKey) => this.ensureRecovered(laneKey),
      resolveRuntimeEnablement: (language) => this.resolveRuntimeEnablement(language),
      isAgentEnvironmentCreationEnabled: this.agentEnvironmentCreationEnabled,
      repairPolicy: this.repairPolicy,
      platform: options.platform
    })
    this.runTerminalization = new NotebookRunTerminalizationOwner({
      repository: this.repository,
      notifyChanged: (session) => this.sessionLifecycle.notifyChanged(session as RuntimeSession),
      afterCommit: async (session, run) => {
        const location = getNotebookFileEvidenceLocation(
          options.dataRoot,
          session.projectId,
          session.sessionId,
          session.lane
        )
        await completeWorkingFileEvidence(
          {
            storageRoot: options.dataRoot,
            root: location.root,
            storageKeyPrefix: location.storageKeyPrefix
          },
          run
        ).catch((error) => {
          this.runtimeLogger.error('Notebook file-evidence receipt settlement failed', {
            ...errorLogFields(error),
            runId: run.runId,
            lane: notebookLaneKey(session.lane)
          })
        })
        if (
          run.executionMode === 'background' &&
          deliversNotebookResultToAgent(run) &&
          options.onBackgroundRunTerminal
        ) {
          const source = notebookRunSourceRef(session, run)
          if (
            run.kernelKind === 'bash' &&
            this.deferredBackgroundShellDeliveryRunIds.has(run.runId)
          ) {
            this.deferredBackgroundShellTerminals.set(run.runId, source)
          } else {
            await options.onBackgroundRunTerminal(source).catch((error) => {
              this.runtimeLogger.error('Background Run delivery fact settlement failed', {
                ...errorLogFields(error),
                runId: run.runId,
                lane: notebookLaneKey(session.lane)
              })
            })
          }
        }
      }
    })
    this.shellProcessOwnership = new ShellProcessOwnershipRegistry(options.dataRoot, {
      processHostPath: resolveNotebookResource(undefined, 'kernel_process_host.js')
    })
    this.helperModules = new NotebookHelperModuleHost(options.helperModuleCatalog)
    this.shellProcess =
      options.shellProcess ??
      new NotebookShellProcessAdapter(
        options.platform,
        options.processSandbox,
        this.shellProcessOwnership,
        options.configRoot
      )
    this.executionOwner = new NotebookExecutionOwner({
      reviewCode: (...args) => this.reviewCode(...args),
      prepareRuntimeSelection: (...args) => this.prepareRuntimeSelection(...args),
      configRoot: options.configRoot,
      storageRoot: options.dataRoot,
      runTerminalization: this.runTerminalization,
      dataExecutionAdmission: this.dataExecutionAdmission,
      environmentStateTracker: this.environmentStateTracker,
      createEnvironmentCaptureTarget: (...args) => this.environmentCaptureTarget(...args),
      setKernelStatus: (session, status, processKey) => session.setKernelStatus(processKey, status),
      persistRecoveredKernelIdle: (session, processKey) =>
        this.sessionLifecycle.persistRecoveredKernelIdle(session as RuntimeSession, processKey),
      getMcpRpcConnectionResolver: () => this.mcpRpcConnectionResolver,
      notifyAvailable: (session, source) =>
        this.sessionLifecycle.notifyAvailable(session as RuntimeSession, source),
      projectDependencies: (session, run, interpreter) =>
        this.dependencyAnalyzer.project({
          projectId: session.projectId,
          sessionId: session.sessionId,
          completedRun: run,
          ...(interpreter ? { interpreter } : {})
        }),
      sourceFileAccessContext: (session, run) =>
        (run.kernelKind === 'python' || run.kernelKind === 'r' || run.kernelKind === 'repl') &&
        run.kernelEpochId &&
        this.dependencyAnalyzer.sourceFileAccessContext
          ? this.dependencyAnalyzer.sourceFileAccessContext({
              projectId: session.projectId,
              sessionId: session.sessionId,
              currentRunId: run.runId,
              includeManagedEnvironment: true,
              language: run.kernelKind,
              environment: run.environment,
              kernelEpochId: run.kernelEpochId
            })
          : Promise.resolve(undefined),
      helperModules: this.helperModules,
      logger: this.runtimeLogger,
      platform: options.platform,
      shellRuntimeBinding: options.shellRuntimeBinding,
      shellProcess: this.shellProcess,
      shellConcurrencyLimit: options.shellConcurrencyLimit,
      getGrantedLocalRoots: options.getGrantedLocalRoots
    })
    this.idleReclamation = new NotebookIdleReclamation({
      resources: () => {
        const resources = [
          ...this.sessionLifecycle.idleInterpreters(),
          ...(this.shellProcess.idleProcesses?.() ?? []).map((resource) => ({
            ...resource,
            release: (stillIdle: () => boolean) =>
              this.sessionLifecycle.reclaimIdleInterpreter(resource, stillIdle)
          }))
        ]
        this.refreshResourceActivity()
        return resources
      },
      memoryPolicy: () => this.getMemoryPolicy(),
      isSessionHeld: options.isSessionExporting,
      isSessionBusy: async (projectId, sessionId) =>
        this.sessionLifecycle.hasPendingWork(sessionId) ||
        (await options.isSessionBusy?.(projectId, sessionId)) === true ||
        this.sessionLifecycle.hasPendingWork(sessionId),
      onFailure: (error) =>
        this.runtimeLogger.error('Notebook idle reclamation failed', errorLogFields(error)),
      onReclamation: (resource, reason, result) =>
        this.runtimeLogger.info('Notebook idle reclamation', {
          projectId: resource.projectId,
          sessionId: resource.sessionId,
          group: resource.group,
          lastUsedAt: resource.lastUsedAt,
          reason,
          result
        })
    })
    this.resourceReleases = new NotebookResourceReleaseOwner({
      resources: (scope) => this.ownedResources(scope),
      hold: (scope, resources) => {
        const releases: Array<() => void> = []
        try {
          releases.push(this.sessionLifecycle.holdSessionResources(scope))
          releases.push(this.executionOwner.fenceShellRuns(scope))
          if (options.holdExternalNotebookStarts)
            releases.push(options.holdExternalNotebookStarts(scope))
          releases.push(
            this.runtimeBindingOwner.tryHoldSessionTeardown(this.resourceLaneKeys(scope, resources))
          )
          return () => {
            for (const release of releases.reverse()) release()
          }
        } catch (error) {
          for (const release of releases.reverse()) release()
          throw error
        }
      },
      observe: (scope, operation) => this.sessionLifecycle.observeSessionRelease(scope, operation),
      block: (scope) => this.blockExecutionIntents(scope),
      decisions: (projectId) => this.executionIntents.blockedContinuations(projectId),
      recordStop: (request, resources, view) =>
        this.processMonitor.recordSessionStop(
          resources,
          view,
          request.stopAll?.comment?.trim() ?? ''
        ),
      blockedReason: (scope, scopeHeld) => {
        if (options.isSessionExporting?.(scope.projectId, scope.sessionId))
          return 'session-exporting'
        if (scopeHeld) return undefined
        return (
          this.sessionLifecycle.resourceReleaseBlockedReason(scope) ??
          (this.runtimeBindingOwner.hasSessionTeardownConflict(
            this.resourceLaneKeys(scope, this.ownedResources(scope))
          )
            ? 'runtime-binding-changing'
            : undefined)
        )
      },
      changed: () => this.refreshResourceActivity(),
      logger: this.runtimeLogger
    })
  }

  private resourceLaneKeys(
    scope: NotebookExecutionIntentScope,
    resources: readonly NotebookOwnedResource[]
  ): string[] {
    return [
      ...Array.from(this.sessions.values())
        .filter(
          (session) =>
            session.projectId === scope.projectId && session.sessionId === scope.sessionId
        )
        .map((session) => notebookLaneKey(session.lane)),
      ...resources.flatMap((resource) => (resource.laneKey ? [resource.laneKey] : []))
    ]
  }

  refreshResourceActivity(): void {
    this.updateMemoryPolicyActivity(this.ownedResources().length > 0)
  }

  async getProjectResources(
    request: NotebookProjectResourcesRequest,
    sessionId?: string
  ): Promise<NotebookProjectResources> {
    return this.resourceReleases.project(request.projectId, sessionId)
  }

  async inspectTaskExecution(
    request: NotebookExecutionIntentScope & {
      includeSessionRefusal?: 'current' | 'latest'
      taskWindow?: { startedAt: number; completedAt?: number }
    }
  ): Promise<import('../../shared/task-api').TaskNotebookExecution> {
    const { projectId, sessionId, promptMessageId } = request
    const scope = { projectId, sessionId }
    const current = this.executionIntents.current(scope)
    const intent =
      promptMessageId === current?.scope.promptMessageId
        ? current
        : promptMessageId
          ? this.executionIntents.resolve(request, promptMessageId)
          : undefined
    // A Session summary follows the composer marker. Task interactions keep their own refusal.
    const currentStop = request.includeSessionRefusal && current?.refusalId ? current : undefined
    const latestStop =
      request.includeSessionRefusal === 'latest' ? currentStop?.latestRefusal : undefined
    const sessionStop = latestStop && !latestStop.refusalWasContinued ? latestStop : currentStop
    const observedIntent = sessionStop ?? intent
    const inTaskWindow = (at: number | undefined): boolean =>
      !request.taskWindow ||
      (at !== undefined &&
        at >= request.taskWindow.startedAt &&
        (request.taskWindow.completedAt === undefined || at < request.taskWindow.completedAt))
    const observedPromptId =
      observedIntent === intent ? promptMessageId : observedIntent?.scope.promptMessageId
    const origin = {
      ...scope,
      ...(observedPromptId ? { promptMessageId: observedPromptId } : {}),
      ...(observedIntent?.scope.messageBranchId
        ? { messageBranchId: observedIntent.scope.messageBranchId }
        : {}),
      ...(observedIntent?.scope.continuedFromRefusalId
        ? { continuedFromRefusalId: observedIntent.scope.continuedFromRefusalId }
        : {})
    }
    const currentRefusal = observedIntent?.refusalId && inTaskWindow(observedIntent.refusalAt)
    if (currentRefusal && observedIntent.refusalReason === ABANDONED_NOTEBOOK_PREPARATION) {
      return {
        ...origin,
        status: 'failed',
        reasonCode: 'notebook_pre_dispatch_failed',
        kernelDispatched: false,
        retryable: false
      }
    }
    if (currentRefusal && observedIntent.hasClaimedContinuation) {
      return {
        ...origin,
        status: 'failed',
        reasonCode: 'NOTEBOOK_EXECUTION_REQUIRES_USER_ACTION',
        refusalId: observedIntent.refusalId,
        refusalReason: observedIntent.refusalReason,
        retryable: false
      }
    }
    if (currentRefusal && (observedIntent === current || observedIntent === sessionStop)) {
      return {
        ...origin,
        status: 'waiting_for_user',
        reasonCode: 'NOTEBOOK_EXECUTION_REQUIRES_USER_ACTION',
        refusalId: observedIntent.refusalId,
        refusalReason: observedIntent.refusalReason,
        owner: 'user',
        requiresUser: true,
        retryable: false,
        next: {
          action: 'continue_notebook_in_app',
          message:
            'Resolve the cause, then have the user send a new message in the original Session and branch in Open-Science. Recheck the same Session afterward.'
        }
      }
    }
    const branch = request.messageBranchId ?? intent?.scope.messageBranchId
    const runs = promptMessageId
      ? (await this.repository.readSessionRuns(projectId, sessionId)).filter(
          (run) =>
            run.source === 'agent' &&
            run.promptMessageId === promptMessageId &&
            (branch === undefined || run.messageBranchId === branch) &&
            inTaskWindow(run.admittedAt ?? run.startedAt)
        )
      : []
    const pendingReviews =
      promptMessageId && request.taskWindow?.completedAt === undefined
        ? this.pendingNotebookReviews?.(sessionId)
        : undefined
    const runtimeReview = pendingReviews?.find(
      (review) =>
        review.kind === 'runtime' &&
        review.projectId === projectId &&
        review.promptMessageId === promptMessageId &&
        (branch === undefined || review.messageBranchId === branch)
    )
    if (runtimeReview?.kind === 'runtime') {
      return {
        ...origin,
        messageBranchId: runtimeReview.messageBranchId,
        ...(runtimeReview.language ? { language: runtimeReview.language } : {}),
        kernelDispatched: false,
        status: 'waiting_for_user',
        reasonCode: 'notebook_runtime_review_required',
        owner: 'user',
        requiresUser: true,
        retryable: false,
        next: {
          action: 'review_notebook_runtime_in_app',
          message:
            'The user needs to approve the selected Notebook environment. This review does not indicate a missing installation. Use get_setup_status to check the language and open_setup with section notebook if the user wants to open Notebook settings. Ask the user to respond to Confirm Notebook kernel and environment in the original Session and branch on the same profile, then recheck this Run.'
        }
      }
    }
    const activeRuns = runs.filter((run) => run.status === 'queued' || run.status === 'running')
    const awaitingReview = activeRuns.findLast((run) =>
      pendingReviews?.some((review) => review.kind === 'code' && review.runId === run.runId)
    )
    if (awaitingReview) {
      return {
        ...origin,
        ...(awaitingReview.messageBranchId
          ? { messageBranchId: awaitingReview.messageBranchId }
          : {}),
        notebookRunId: awaitingReview.runId,
        kernelDispatched: false,
        status: 'waiting_for_user',
        reasonCode: 'notebook_code_review_required',
        owner: 'user',
        requiresUser: true,
        retryable: false,
        next: {
          action: 'review_notebook_code_in_app',
          message:
            'Ask the user to open the original Session and branch in Open-Science on the same profile and decide the pending Notebook code review. Recheck this Run after the user responds.'
        }
      }
    }
    const lastRun = runs.findLast(
      (run): run is typeof run & { kernelKind: NotebookLanguage } =>
        run.kernelKind === 'python' || run.kernelKind === 'r'
    )
    if (!lastRun) {
      return {
        ...origin,
        status: 'unconfirmed',
        reasonCode: intent?.refusalId ? 'notebook_intent_stopped' : 'notebook_evidence_unavailable'
      }
    }
    const status = lastRun.status
    const evidence = {
      ...origin,
      ...(lastRun.messageBranchId ? { messageBranchId: lastRun.messageBranchId } : {}),
      notebookRunId: lastRun.runId,
      language: lastRun.kernelKind,
      ...(lastRun.frozenRuntimeTarget?.runtimeId || lastRun.runtimeId
        ? { runtimeId: lastRun.frozenRuntimeTarget?.runtimeId ?? lastRun.runtimeId }
        : {}),
      ...(lastRun.frozenRuntimeTarget?.source
        ? { runtimeSource: lastRun.frozenRuntimeTarget.source }
        : {}),
      ...(lastRun.kernelDispatched === undefined
        ? {}
        : { kernelDispatched: lastRun.kernelDispatched })
    }
    if (status === 'queued') return { ...evidence, status: 'preparing' }
    if (status === 'running') return { ...evidence, status }
    if (status === 'completed') {
      return lastRun.kernelDispatched === true
        ? { ...evidence, status }
        : { ...evidence, status: 'unconfirmed', reasonCode: 'notebook_dispatch_unconfirmed' }
    }
    return {
      ...evidence,
      status: 'failed',
      reasonCode:
        status !== 'failed'
          ? `notebook_${status}`
          : lastRun.kernelDispatched === false
            ? 'notebook_pre_dispatch_failed'
            : 'notebook_execution_failed'
    }
  }

  async releaseSessionResources(
    request: ReleaseNotebookSessionResourcesRequest,
    assertCurrent: () => void,
    externalReview?: ExternalNotebookReleaseReview
  ): Promise<NotebookResourceRelease> {
    return this.resourceReleases.release(request, assertCurrent, externalReview)
  }

  getResourceRelease(request: NotebookResourceReleaseRequest): NotebookResourceRelease {
    return this.resourceReleases.get(request)
  }

  async retryResourceRelease(
    request: NotebookResourceReleaseRequest,
    assertCurrent: () => void
  ): Promise<NotebookResourceRelease> {
    return this.resourceReleases.retry(request, assertCurrent)
  }

  async waitForSessionTeardown(
    scope: { projectId?: string; sessionId?: string } = {}
  ): Promise<void> {
    await this.sessionLifecycle.waitForSessionTeardown(scope)
    if (this.ownedResources(scope).some((resource) => resource.phase === 'cleanup-pending'))
      throw new Error(
        'Notebook cleanup is incomplete. Retry the original cleanup before exporting.'
      )
  }

  noteSessionActivity(sessionId: string): void {
    this.idleReclamation.activityChanged(sessionId)
  }

  async getProcessMonitor(
    request: NotebookProcessMonitorRequest = {}
  ): Promise<NotebookProcessMonitorSnapshot> {
    if (
      !request ||
      (request.sourceIds !== undefined &&
        (!Array.isArray(request.sourceIds) ||
          request.sourceIds.length > 100 ||
          request.sourceIds.some((id) => typeof id !== 'string')))
    )
      throw new Error('Invalid kernel source selection.')
    const sourceIds = new Set(request.sourceIds ?? [])
    const snapshot = await this.processMonitor.snapshot()
    const resourceProjectIds = new Set<string>()
    for (const { projectId, sessionId, group } of this.ownedResources())
      if (projectId && sessionId && group !== 'operation') resourceProjectIds.add(projectId)
    return {
      ...snapshot,
      resourceProjectIds: [...resourceProjectIds],
      instances: snapshot.instances.map(({ lastCell, ...item }) =>
        sourceIds.has(item.id) ? { ...item, lastCell } : item
      )
    }
  }

  async terminateMonitoredProcess(request: TerminateNotebookProcessRequest): Promise<void> {
    if (!request) throw new Error('Invalid Notebook process selection.')
    const release = this.sessionLifecycle.holdSessionResources(request, 'stop-process')
    try {
      await this.processMonitor.terminateRequest(request)
    } finally {
      release()
    }
  }

  manualKernelTerminations(
    projectId: string,
    sessionId: string
  ): import('../../shared/notebook-process-monitor').ManualKernelTermination[] {
    return this.processMonitor.manualTerminations(projectId, sessionId).slice(-10)
  }

  private monitoredInterpreters(): MonitoredInterpreter[] {
    return [
      ...[...this.sessions.values()].flatMap((session) =>
        session.monitoredProcesses().map((item) => {
          const kind =
            item.processKey === 'repl'
              ? ('repl' as const)
              : item.processKey.startsWith('r:')
                ? ('r' as const)
                : ('python' as const)
          const environment =
            kind === 'repl' ? undefined : item.processKey.slice(item.processKey.indexOf(':') + 1)
          return {
            ...item,
            projectId: session.projectId,
            sessionId: session.sessionId,
            lane: notebookLaneKey(session.lane),
            kind,
            environment,
            terminate: async (force?: boolean) => {
              const ownsEpoch =
                item.kernelEpochId !== undefined &&
                this.sessions.get(session.lane) === session &&
                session.currentKernelEpochId(item.processKey) === item.kernelEpochId
              const stopping = force ? item.terminate(true) : item.terminate()
              if (!ownsEpoch) return stopping

              // The executor has detached the process. Invalidate its epoch before an admitted
              // run resumes dispatch, and fence fresh work only until status is persisted.
              const projection = session.retireKernelEpochAndProject(item.processKey, async () => {
                await this.sessionLifecycle.persistKernelStatus(
                  session,
                  'terminated',
                  item.processKey
                )
                this.sessionLifecycle.notifyChanged(session)
              })
              session.blockKernelExecutionUntil(item.processKey, projection)
              const results = await Promise.allSettled([stopping, projection])
              const failure = results.find((result) => result.status === 'rejected')
              if (failure) throw failure.reason
            }
          }
        })
      ),
      ...(this.shellProcess.monitoredProcesses?.() ?? [])
    ]
  }

  private async resolveRuntimeEnablement(
    language: NotebookLanguage
  ): Promise<RuntimeEnablement | undefined> {
    const resolver = this.runtimeEnablementResolver
    if (!resolver) return undefined
    try {
      return await resolver(language)
    } catch {
      return undefined
    }
  }

  // Wires the provisioner-backed environment manager after construction (the provisioner is built in
  // main/ipc.ts alongside the env gate, after this service exists), mirroring the resolver setters.
  setEnvironmentManager(manager: NotebookEnvironmentManager): void {
    this.environmentManagement.setManager(manager)
  }

  setEnvironmentStartupBarrier(barrier: Promise<void>): void {
    this.environmentStartupBarrier = barrier
  }

  // Wires the (serialized) default-env provisioner used to build default-python/default-r on demand.
  setDefaultEnvProvisioner(
    provisioner: DefaultEnvProvisioner,
    onProgress: (progress: ProvisionProgress) => void = () => undefined
  ): void {
    this.environmentOperations.setDefaultEnvProvisioner(provisioner, onProgress)
  }

  // Before running a data cell against a DEFAULT env, build it from the offline bundle if it isn't
  // materialized yet — so an agent's first R (or Python) run auto-provisions instead of erroring and
  // nudging the agent to create a redundant named env. Named envs are NOT auto-created here: the agent
  // must create those explicitly (a missing named env still surfaces the executor's error). Never
  // True when the app-managed default env for a language has been EXPLICITLY disabled in Settings. The
  // default is enabled by its provenance unless an explicit `false` override exists (keyed by the
  // interpreter's real path — the same key the Settings toggle persists). Used to refuse a no-binding
  // run against a disabled default instead of silently provisioning + running it.
  private async isDefaultEnvDisabled(
    language: NotebookLanguage,
    runtimeRootDir: string
  ): Promise<boolean> {
    const enablement = await this.resolveRuntimeEnablement(language)
    if (!enablement) return false
    const prefix = envPrefix(
      runtimeRootDir,
      language === 'r' ? DEFAULT_R_ENV : DEFAULT_PY_ENV,
      this.options.platform
    )
    const interp =
      language === 'r'
        ? rBin(prefix, this.options.platform)
        : pythonBin(prefix, this.options.platform)
    // Match by real path if the interpreter is on disk (how the Settings card keys it); else the path
    // as-is (an unprovisioned default can't have been toggled, so this only matters once it exists).
    let envId = interp
    try {
      envId = realpathSync(interp)
    } catch {
      // Not on disk yet — keep the raw path.
    }
    return enablement.enabled[envId] === false || enablement.enabled[interp] === false
  }

  private defaultEnvNameFor(language: NotebookLanguage): string {
    return language === 'r' ? DEFAULT_R_ENV : DEFAULT_PY_ENV
  }

  private restartRecommendationScope(
    session: RuntimeSession,
    key: string
  ): { sessionId: string; runtimeId: string } | undefined {
    if (key !== dataProcessKey('r', DEFAULT_R_ENV)) return undefined
    const binding = session.runtimeBinding('r')
    return binding?.source === 'external'
      ? { sessionId: session.id, runtimeId: binding.runtimeId }
      : undefined
  }

  // The Session binding picks the run's conda env. External or missing bindings use the language's
  // default env key, even when an external binding overrides the interpreter.
  private resolveRunEnv(session: RuntimeSession, language: NotebookLanguage): string {
    const binding = session.runtimeBinding(language)
    if (binding?.source === 'managed' && binding.envName) return binding.envName
    return this.defaultEnvNameFor(language)
  }

  private environmentCaptureTarget(
    language: NotebookLanguage,
    environmentName: string,
    binding: InternalRuntimeBinding | undefined,
    resolvedInterpreter: ResolvedInterpreter | undefined,
    runtimeRootDir: string
  ): EnvironmentCaptureTarget {
    const prefix = envPrefix(runtimeRootDir, environmentName, this.options.platform)
    return {
      language,
      environmentName,
      runtimeSource: binding?.source === 'external' ? 'external' : 'managed',
      command:
        resolvedInterpreter?.command ??
        (language === 'r'
          ? rScriptBin(prefix, this.options.platform)
          : pythonBin(prefix, this.options.platform)),
      args: resolvedInterpreter?.args,
      ...(resolvedInterpreter?.condaPrefix || binding?.source !== 'external'
        ? { condaPrefix: resolvedInterpreter?.condaPrefix ?? prefix }
        : {})
    }
  }

  // list_notebook_runtimes: the enabled runtimes for both languages, each flagged with whether it is
  // this session's current binding. Never returns a disabled runtime.
  async listRuntimes(request: NotebookSessionRequest): Promise<{
    runtimes: NotebookRuntimeListing[]
    bindings: NotebookRuntimeBindings
  }> {
    return this.sessionLifecycle.runProjectOperation(request, async () => {
      const session = await this.sessionLifecycle.ensure(request)
      return this.runtimeBindingOwner.list(session)
    })
  }

  // notebook_bind_runtime: the FIRST binding of a language for the session. Refuses a disabled/unknown
  // runtime; refuses re-binding a different runtime (use notebook_switch_runtime to change).
  async bindRuntime(
    request: NotebookSessionRequest & { language: NotebookLanguage; runtimeId: string },
    signal?: AbortSignal,
    admission?: Readonly<{ requireHostDecision: true }>
  ): Promise<RuntimeBindingOperationResult> {
    return this.changeRuntimeBinding(request, 'bind', signal, admission?.requireHostDecision)
  }

  async bindTaskRuntime(
    request: NotebookSessionRequest & { language: NotebookLanguage; runtimeId: string },
    signal: AbortSignal
  ): Promise<void> {
    const result = await this.changeRuntimeBinding(request, 'bind', signal, false, true)
    if ('error' in result) throw new Error(result.error)
  }

  // An explicit switch stops the previous kernel before committing the new runtime selection.
  async switchRuntime(
    request: NotebookSessionRequest & { language: NotebookLanguage; runtimeId: string },
    signal?: AbortSignal
  ): Promise<RuntimeBindingOperationResult> {
    return this.changeRuntimeBinding(request, 'switch', signal)
  }

  private async changeRuntimeBinding(
    request: NotebookSessionRequest & { language: NotebookLanguage; runtimeId: string },
    operation: 'bind' | 'switch',
    signal?: AbortSignal,
    requireHostDecision = false,
    requireRunnable = false
  ): Promise<RuntimeBindingOperationResult> {
    return this.sessionLifecycle.runProjectOperation(request, (deletionSignal) =>
      this.runtimeBindingOwner.runWrite(
        notebookLaneKey(this.sessionLifecycle.laneForRequest(request)),
        async () => {
          const session = await this.sessionLifecycle.ensure(request)
          let kernelStopped = false
          let bindingChanged = false
          const stoppedDiagnostic =
            ' The previous kernel has stopped; its variables are gone. The next execution starts a fresh kernel.'
          const stopKernel = async (): Promise<void> => {
            const oldEnv = this.resolveRunEnv(session, request.language)
            const status = session.kernelStatus(dataProcessKey(request.language, oldEnv))
            const kind = request.language === 'r' ? 'r' : 'python'
            await session.terminateExecutor(kind, oldEnv)
            kernelStopped = status !== undefined && status !== 'terminated'
            await this.tearDownLanguageBinding(session, request.language, oldEnv)
          }
          try {
            const result = await this.runtimeBindingOwner[operation](
              session,
              request.language,
              request.runtimeId,
              async (binding?: NotebookSessionRuntimeBinding) => {
                signal?.throwIfAborted()
                deletionSignal.throwIfAborted()
                if (binding) {
                  await this.reviewRuntimeBinding(
                    session,
                    request.language,
                    binding,
                    operation,
                    signal ? AbortSignal.any([signal, deletionSignal]) : deletionSignal,
                    {
                      requireHostDecision,
                      requireRunnable,
                      permissionPrompts: readTrustedNotebookBindingPermissionPrompts(request),
                      provenanceContext: request.provenanceContext
                    }
                  )
                }
                if (operation === 'bind') {
                  if (session.runtimeBinding(request.language)) return
                  if (binding?.source !== 'external') return
                  const env = this.resolveRunEnv(session, request.language)
                  if (session.kernelStatus(dataProcessKey(request.language, env)) === undefined)
                    return
                }
                await stopKernel()
              },
              () => {
                signal?.throwIfAborted()
                deletionSignal.throwIfAborted()
              }
            )
            bindingChanged = 'bound' in result || result.bindingChanged
            return kernelStopped && 'error' in result
              ? { ...result, error: result.error + stoppedDiagnostic }
              : result
          } catch (error) {
            if (!kernelStopped) throw error
            throw new Error(String(error) + stoppedDiagnostic, { cause: error })
          } finally {
            if (kernelStopped || bindingChanged) this.sessionLifecycle.notifyChanged(session)
          }
        }
      )
    )
  }

  // WS11: how many live sessions are bound to a runtime, split by kernel state, so Settings can warn
  // before disabling it. Counts only sessions whose binding for this language IS this runtime; a
  // running cell → running, a live-but-idle kernel → idle, a bound session with no live kernel →
  // dormant (nothing to drain). Purely in-memory (no disk read).
  describeRuntimeUsage(language: NotebookLanguage, runtimeId: string): RuntimeUsage {
    return this.environmentOperations.describeRuntimeUsage(language, runtimeId)
  }

  // WS10: a runtime was DISABLED in Settings. Revoke it from every session bound to it — mark the
  // binding unavailable/disabled so subsequent execute/install REJECT with RUNTIME_BINDING_UNAVAILABLE
  // (no silent fallback); an in-flight run is left to finish (its kernel drains, then idle-times out —
  // explicit post-drain kernel teardown is WS5). The agent recovers via list_notebook_runtimes ->
  // notebook_switch_runtime. See [[notebook-runtime-disable-binding-lifecycle]].
  async revokeRuntime(
    language: NotebookLanguage,
    runtimeId: string,
    options: { force?: boolean; waitForDrain?: boolean } = {}
  ): Promise<void> {
    await this.environmentOperations.revokeRuntime(language, runtimeId, options)
  }

  // Clears the state of ONE (language, env) runtime after its kernel was torn down on switch: drops its
  // live status, terminated flag, and execution-queue tail so the rebound runtime starts clean. Only
  // the given env's process key is affected; the other language and other envs are untouched.
  private async tearDownLanguageBinding(
    session: RuntimeSession,
    language: NotebookLanguage,
    env: string
  ): Promise<void> {
    const processKey = dataProcessKey(language, env)
    await this.sessionLifecycle.clearPersistedKernelTermination(session, processKey)
    const restartScope = this.restartRecommendationScope(session, processKey)
    if (restartScope)
      this.environmentOperations.clearRestartRecommendations([processKey], restartScope)
    session.clearProcessState(processKey)
  }

  // Wires the connector RPC connection lookup after construction (the local RPC server that provides
  // it is itself constructed with this service as a dependency, so it cannot be passed in up front).
  setMcpRpcConnectionResolver(
    resolver: (binding: McpRpcConnectionBinding) => Promise<McpRpcConnection>
  ): void {
    this.mcpRpcConnectionResolver = resolver
  }

  // Composes the app-owned completion gate into the actual repl_execute return path. The adapter is
  // injected because concrete provider cancellation/reconfiguration/continuation belongs to later
  // framework-specific work, while this service owns the provider-neutral timing boundary now.
  setControlCompletionInterceptor(
    interceptor: NotebookControlCompletionInterceptor | undefined
  ): void {
    this.executionOwner.setControlCompletionInterceptor(interceptor)
  }

  // Starts an exclusive agent/user write stream into a cell and locks notebook editing.
  async beginCodeCell(
    request: BeginNotebookCodeCellRequest,
    signal?: AbortSignal
  ): Promise<{
    sessionId: string
    cellId: string
    writeId: string
    status: NotebookCell['status']
  }> {
    return this.sessionLifecycle.runProjectOperation(request, async () => {
      const session = await this.sessionLifecycle.ensure(request)
      const cellId = request.cellId ?? `cell-${randomUUID()}`
      const writeId = `write-${randomUUID()}`
      const source = request.source ?? 'agent'
      const cell = session.beginCellWrite(
        {
          cellId,
          language: request.language,
          writeId,
          source,
          startedAt: Date.now()
        },
        signal
          ? {
              signal,
              onAbort: () => this.sessionLifecycle.notifyChanged(session, { codeWriteOnly: true })
            }
          : undefined
      )

      this.sessionLifecycle.notifyAvailable(session, source)
      this.sessionLifecycle.notifyChanged(session, { codeWriteOnly: true })

      return { sessionId: session.sessionId, cellId, writeId, status: cell.status }
    })
  }

  // Appends raw code text to the locked cell and streams the change to the preview.
  async appendCodeCell(request: AppendNotebookCodeCellRequest): Promise<{
    sessionId: string
    cellId: string
    writeId: string
    receivedBytes: number
  }> {
    return this.sessionLifecycle.runProjectOperation(request, async () => {
      const session = await this.sessionLifecycle.ensure(request)
      const current = session.cellView(request.cellId)
      try {
        assertNotebookCodeAppendWithinLimit(current.code, request.delta)
      } catch (error) {
        session.abortCellWrite(request.cellId, request.writeId)
        this.sessionLifecycle.notifyChanged(session, { codeWriteOnly: true })
        throw error
      }
      const cell = session.appendCellCode(request.cellId, request.writeId, request.delta)
      this.sessionLifecycle.notifyChanged(session, { codeAppendOnly: true })

      return {
        sessionId: session.sessionId,
        cellId: cell.id,
        writeId: request.writeId,
        receivedBytes: Buffer.byteLength(cell.code, 'utf8')
      }
    })
  }

  // Releases a write lock so the completed cell can be run by the same shared interpreter.
  async finishCodeCell(request: FinishNotebookCodeCellRequest): Promise<{
    sessionId: string
    cellId: string
    code: string
    status: NotebookCell['status']
  }> {
    return this.sessionLifecycle.runProjectOperation(request, async () => {
      const session = await this.sessionLifecycle.ensure(request)
      const cell = session.finishCellWrite(request.cellId, request.writeId)
      this.sessionLifecycle.notifyChanged(session, { codeWriteOnly: true })

      return { sessionId: session.sessionId, cellId: cell.id, code: cell.code, status: cell.status }
    })
  }

  // Explicit recovery uses the same lane lookup and exact write identity as append/finish.
  async abortCodeCell(request: AbortNotebookCodeCellRequest): Promise<{
    sessionId: string
    cellId: string
    code: string
    status: NotebookCell['status']
  }> {
    return this.sessionLifecycle.runProjectOperation(request, async () => {
      const session = await this.sessionLifecycle.ensure(request)
      const cell = session.abortCellWrite(request.cellId, request.writeId)
      this.sessionLifecycle.notifyChanged(session, { codeWriteOnly: true })
      return { sessionId: session.sessionId, cellId: cell.id, code: cell.code, status: cell.status }
    })
  }

  // Compatibility facade: Session lookup and public summary projection stay here; lifecycle is owned.
  async runCell(
    request: RunNotebookCellRequest,
    signal?: AbortSignal,
    helperModules?: readonly string[]
  ): Promise<NotebookRunSummary> {
    if (request.background) {
      throw new NotebookBackgroundRunError(
        {
          code: 'BACKGROUND_EXECUTION_REQUIRES_BACKGROUND_API',
          stage: 'pre-admission',
          retryable: false,
          hint: 'Submit background work through notebook_execute with background:true.'
        },
        'Background execution must use the background admission path.'
      )
    }
    request = await this.admitExecutionRequest(request, signal)
    return this.sessionLifecycle.runProjectOperation(request, async (deletionSignal) => {
      const session = await this.sessionLifecycle.ensure(request)
      // Select the execution route only after an admitted binding transition has committed or
      // reconciled its failure; the old interpreter must not restart during stop/persist.
      await this.runtimeBindingOwner.waitForWrites(notebookLaneKey(session.lane))
      const { run, dependencyProjection } = await this.executionOwner.executeDataCell(
        session,
        request,
        this.runtimeSelectionExecutionSignal(
          request,
          signal ? [signal, deletionSignal] : [deletionSignal]
        ),
        helperModules
      )
      return this.sessionReadModel.toRunSummary(session, run, dependencyProjection)
    })
  }

  // Convenience path used by the terminal and MCP to write a temporary cell and run it.
  async execute(
    request: ExecuteNotebookCodeRequest,
    signal?: AbortSignal
  ): Promise<NotebookRunSummary> {
    if (request.background) {
      throw new NotebookBackgroundRunError(
        {
          code: 'BACKGROUND_EXECUTION_REQUIRES_BACKGROUND_API',
          stage: 'pre-admission',
          retryable: false,
          hint: 'Submit background work through notebook_execute with background:true.'
        },
        'Background execution must use the background admission path.'
      )
    }
    assertNotebookCodeWithinLimit(request.code)
    request = await this.admitExecutionRequest(request, signal)
    const begin = await this.beginCodeCell(request, signal)

    await this.appendCodeCell({
      ...request,
      writeId: begin.writeId,
      cellId: begin.cellId,
      delta: request.code
    })
    await this.finishCodeCell({
      ...request,
      writeId: begin.writeId,
      cellId: begin.cellId
    })

    let result: NotebookRunSummary
    try {
      result = await this.runCell(
        {
          ...request,
          cellId: begin.cellId
        },
        signal,
        request.helperModules
      )
    } catch (error) {
      if (!signal?.aborted || error !== signal.reason) throw error
      const projectId = resolveProjectId(request, this.options.projectId)
      const document = await this.repository.findExisting(projectId, request.sessionId)
      const cancelled = document?.runs.find(
        (run) => run.cellId === begin.cellId && run.status === 'cancelled'
      )
      if (!document || !cancelled) throw error
      // The execute convenience facade historically resolves an admitted queued cancellation to
      // its durable terminal Run. Direct runCell callers still receive their AbortSignal reason.
      result = this.sessionReadModel.toRunSummaryFromDocument(document, cancelled)
    }
    if (result.cellId !== begin.cellId) {
      await this.sessionLifecycle
        .runProjectOperation(request, async () => {
          const session = await this.sessionLifecycle.ensure(request)
          if (session.discardUnusedCell(begin.cellId)) this.sessionLifecycle.notifyChanged(session)
        })
        .catch(() => undefined)
    }
    return result
  }

  async executeBackground(
    request: ExecuteNotebookCodeRequest,
    signal?: AbortSignal
  ): Promise<NotebookBackgroundRunReceipt> {
    if (!this.pythonRBackgroundExecutionEnabled) {
      throw new NotebookBackgroundRunError(
        {
          code: 'NOTEBOOK_BACKGROUND_EXECUTION_DISABLED',
          stage: 'pre-admission',
          retryable: false,
          hint: 'Use foreground execution unless background execution is enabled.'
        },
        'Background execution is disabled.'
      )
    }
    if (signal?.aborted) throw signal.reason
    assertNotebookCodeWithinLimit(request.code)
    const controller = new AbortController()
    const cancelBeforeReceipt = (): void => controller.abort(signal?.reason)
    signal?.addEventListener('abort', cancelBeforeReceipt, { once: true })
    try {
      request = await this.admitExecutionRequest(request, controller.signal)
      const begin = await this.beginCodeCell(request)
      try {
        await this.appendCodeCell({
          ...request,
          writeId: begin.writeId,
          cellId: begin.cellId,
          delta: request.code
        })
        await this.finishCodeCell({ ...request, writeId: begin.writeId, cellId: begin.cellId })
        signal?.throwIfAborted()
        return await this.startBackgroundDataRun(
          { ...request, cellId: begin.cellId },
          controller,
          signal,
          request.helperModules
        )
      } catch (error) {
        await this.sessionLifecycle
          .runProjectOperation(request, async () => {
            const session = await this.sessionLifecycle.ensure(request)
            if (session.discardUnusedCell(begin.cellId))
              this.sessionLifecycle.notifyChanged(session)
          })
          .catch(() => undefined)
        throw error
      }
    } finally {
      signal?.removeEventListener('abort', cancelBeforeReceipt)
    }
  }

  private async startBackgroundDataRun(
    request: RunNotebookCellRequest,
    controller: AbortController,
    transportSignal?: AbortSignal,
    helperModules?: readonly string[]
  ): Promise<NotebookBackgroundRunReceipt> {
    const createdCellId = request.cellId
    const cancelBeforeReceipt = (): void => controller.abort(transportSignal?.reason)
    transportSignal?.addEventListener('abort', cancelBeforeReceipt, { once: true })
    let resolveReceipt!: (receipt: NotebookBackgroundRunReceipt) => void
    let rejectReceipt!: (error: unknown) => void
    const receiptPromise = new Promise<NotebookBackgroundRunReceipt>((resolve, reject) => {
      resolveReceipt = resolve
      rejectReceipt = reject
    })
    const projectId = resolveProjectId(request, this.options.projectId)
    let admittedRunId: string | undefined
    const completion = this.sessionLifecycle
      .runProjectOperation(request, async (deletionSignal) => {
        const session = await this.sessionLifecycle.ensure(request)
        const executionSignal = this.runtimeSelectionExecutionSignal(request, [
          controller.signal,
          deletionSignal
        ])
        const { run, dependencyProjection } = await this.executionOwner.executeDataCell(
          session,
          request,
          executionSignal,
          helperModules,
          (admitted) => {
            admittedRunId = admitted.runId
            this.observeBackgroundAdmission(projectId, request.sessionId, admitted)
            transportSignal?.removeEventListener('abort', cancelBeforeReceipt)
            const receipt = this.backgroundReceipt(projectId, request.sessionId, admitted)
            if (!this.backgroundRuns.has(admitted.runId)) {
              this.backgroundRuns.set(admitted.runId, {
                controller,
                completion,
                activity: this.backgroundRunActivity(projectId, request.sessionId, admitted)
              })
            }
            resolveReceipt(receipt)
          }
        )
        const summary = this.sessionReadModel.toRunSummary(session, run, dependencyProjection)
        if (summary.cellId !== createdCellId && session.discardUnusedCell(createdCellId)) {
          this.sessionLifecycle.notifyChanged(session)
        }
        return summary
      })
      .finally(() => transportSignal?.removeEventListener('abort', cancelBeforeReceipt))
    completion.catch((error) => {
      if (!admittedRunId) {
        rejectReceipt(
          error instanceof NotebookBackgroundRunError
            ? error
            : new NotebookBackgroundRunError(
                {
                  code:
                    typeof (error as { code?: unknown })?.code === 'string'
                      ? ((error as { code: string }).code ?? 'BACKGROUND_RUN_ADMISSION_FAILED')
                      : 'BACKGROUND_RUN_ADMISSION_FAILED',
                  stage: 'pre-admission',
                  retryable: Boolean(request.executionInvocationId),
                  hint: request.executionInvocationId
                    ? 'Query background_run with this submissionIdentity before deciding whether to submit again.'
                    : 'No Run lookup identity is available, so this result cannot confirm whether a Run was accepted. Do not resubmit the same work; application-side recovery is required.',
                  ...(request.executionInvocationId
                    ? { submissionIdentity: request.executionInvocationId }
                    : {})
                },
                error instanceof Error ? error.message : String(error)
              )
        )
      }
    })
    const removeCompletedRun = (): void => {
      if (admittedRunId && this.backgroundRuns.get(admittedRunId)?.completion === completion) {
        this.backgroundRuns.delete(admittedRunId)
      }
    }
    void completion.then(removeCompletedRun, removeCompletedRun)
    return receiptPromise
  }

  private backgroundReceipt(
    projectId: string,
    sessionId: string,
    run: NotebookRunRecord
  ): NotebookBackgroundRunReceipt {
    if (!run.submissionIdentity) {
      throw new Error(`Background Run is missing its submission identity: ${run.runId}`)
    }
    return {
      runId: run.runId,
      executionType:
        run.kernelKind === 'repl'
          ? 'javascript-repl'
          : run.kernelKind === 'bash'
            ? 'shell-command'
            : run.kernelKind === 'r'
              ? 'r-notebook-run'
              : 'python-notebook-run',
      projectId,
      sessionId,
      status: run.status,
      acceptedAt: run.admittedAt ?? run.startedAt,
      lifecycleScope: 'app-process',
      submissionIdentity: run.submissionIdentity,
      ...(run.shellConcurrency ? { shellConcurrency: run.shellConcurrency } : {})
    }
  }

  private backgroundRunActivity(
    projectId: string,
    sessionId: string,
    run: NotebookRunRecord
  ): NotebookProjectBackgroundRunActivity {
    const title =
      run.script
        .split(/\r?\n/u)
        .find((line) => line.trim())
        ?.trim()
        .slice(0, 80) || run.runId
    if (run.kernelKind === 'bash') {
      return {
        projectId,
        sessionId,
        runId: run.runId,
        executionType: 'shell',
        title,
        acceptedAt: run.admittedAt ?? run.startedAt
      }
    }
    if (run.kernelKind === 'repl') {
      return {
        projectId,
        sessionId,
        runId: run.runId,
        executionType: 'repl',
        processKey: 'repl',
        title,
        acceptedAt: run.admittedAt ?? run.startedAt
      }
    }
    const executionType = run.kernelKind === 'r' ? 'r' : 'python'
    const environment = run.environment ?? (executionType === 'r' ? DEFAULT_R_ENV : DEFAULT_PY_ENV)
    return {
      projectId,
      sessionId,
      runId: run.runId,
      executionType,
      processKey: `${executionType}:${environment}`,
      title,
      acceptedAt: run.admittedAt ?? run.startedAt
    }
  }

  private observeBackgroundAdmission(
    projectId: string,
    sessionId: string,
    run: NotebookRunRecord
  ): void {
    const observe = this.options.onBackgroundRunAdmitted
    if (!observe || !deliversNotebookResultToAgent(run)) return
    void observe(notebookRunSourceRef({ projectId, sessionId }, run)).catch((error) => {
      this.runtimeLogger.error('Background Run activity projection failed', {
        ...errorLogFields(error),
        runId: run.runId
      })
    })
  }

  async waitForBackgroundRun(runId: string): Promise<void> {
    await this.backgroundRuns.get(runId)?.completion
  }

  async getBackgroundRun(
    request: NotebookBackgroundRunLookupRequest,
    observation?: Readonly<{ consumer: 'agent' }>
  ): Promise<NotebookBackgroundRunResult> {
    if (!request.runId && !request.submissionIdentity) {
      throw new NotebookBackgroundRunError(
        {
          code: 'BACKGROUND_RUN_ID_REQUIRED',
          stage: 'query',
          retryable: false,
          hint: 'Provide the saved runId or submissionIdentity.'
        },
        'Provide runId or submissionIdentity.'
      )
    }
    try {
      return await this.sessionLifecycle.runProjectOperation(request, async () => {
        const projectId = resolveProjectId(request, this.options.projectId)
        const found = await this.repository.findOwnedRun(
          projectId,
          request.sessionId,
          request.agentFrameId,
          request
        )
        if (
          !found ||
          found.run.executionMode !== 'background' ||
          (request.branchId !== undefined && found.run.messageBranchId !== request.branchId)
        ) {
          throw new NotebookBackgroundRunError(
            {
              code: 'BACKGROUND_RUN_NOT_FOUND',
              stage: 'query',
              retryable: true,
              hint: 'Check the saved runId and submissionIdentity before deciding whether to resubmit.',
              ...(request.runId ? { runId: request.runId } : {}),
              ...(request.submissionIdentity
                ? { submissionIdentity: request.submissionIdentity }
                : {})
            },
            'No matching local background Run exists in this Agent Frame.'
          )
        }
        let followUpDelivery: NotebookBackgroundRunResult['followUpDelivery']
        const result = {
          receipt: this.backgroundReceipt(projectId, request.sessionId, found.run),
          run: this.sessionReadModel.toRunSummaryFromDocument(found.document, found.run)
        }
        const observed = notebookRunSourceRef(
          { projectId, sessionId: request.sessionId },
          found.run
        )
        const terminal = found.run.status !== 'queued' && found.run.status !== 'running'
        if (terminal && observation?.consumer === 'agent' && this.options.onBackgroundRunObserved) {
          followUpDelivery = await this.options.onBackgroundRunObserved(observed).catch((error) => {
            this.runtimeLogger.warn('Background Run observation settlement failed', {
              runId: found.run.runId,
              ...errorLogFields(error)
            })
            throw error
          })
        } else if (observation?.consumer === 'agent') {
          followUpDelivery = 'pending'
        }
        return { ...result, ...(followUpDelivery ? { followUpDelivery } : {}) }
      })
    } catch (error) {
      if (error instanceof NotebookBackgroundRunError) throw error
      throw new NotebookBackgroundRunError(
        {
          code: 'BACKGROUND_RUN_RESULT_UNAVAILABLE',
          stage: 'query',
          retryable: true,
          hint: 'Keep the Run receipt and retry the query later; do not resubmit the command.',
          ...(request.runId ? { runId: request.runId } : {}),
          ...(request.submissionIdentity ? { submissionIdentity: request.submissionIdentity } : {})
        },
        'The local background Run result is temporarily unavailable.'
      )
    }
  }

  async cancelBackgroundRun(
    request: NotebookBackgroundRunLookupRequest,
    observation?: Readonly<{ consumer: 'agent' }>
  ): Promise<NotebookBackgroundRunResult> {
    let current: NotebookBackgroundRunResult
    try {
      current = await this.getBackgroundRun(request, observation)
    } catch (error) {
      if (error instanceof NotebookBackgroundRunError) {
        throw new NotebookBackgroundRunError({ ...error.detail, stage: 'cancel' }, error.message)
      }
      throw error
    }
    if (current.run.status === 'queued' || current.run.status === 'running') {
      const reason = new Error('Background Run cancelled explicitly.')
      if (current.run.kernelKind === 'bash') {
        // Use the same write-before-abort boundary as teardown, scoped to the authorized Run.
        // Other subscribers must see cancellation intent while guest cleanup is still running.
        await this.executionOwner.cancelShellRuns(
          {
            projectId: current.receipt.projectId,
            sessionId: request.sessionId,
            runId: current.run.runId
          },
          reason
        )
      } else {
        this.backgroundRuns.get(current.run.runId)?.controller.abort(reason)
      }
      await this.waitForBackgroundRun(current.run.runId)
    }
    try {
      return await this.getBackgroundRun({ ...request, runId: current.run.runId }, observation)
    } catch (error) {
      if (error instanceof NotebookBackgroundRunError) {
        throw new NotebookBackgroundRunError({ ...error.detail, stage: 'cancel' }, error.message)
      }
      throw error
    }
  }

  // Compatibility facade for the control-plane REPL. Admission, capability lifetime, dispatch,
  // terminalization, and completion interception belong to NotebookExecutionOwner.
  async executeControl(
    request: ExecuteNotebookControlRequest,
    signal?: AbortSignal,
    onExecutionSettled?: (error?: unknown) => void
  ): Promise<NotebookControlResult> {
    if (request.background) {
      throw new NotebookBackgroundRunError(
        {
          code: 'BACKGROUND_EXECUTION_REQUIRES_BACKGROUND_API',
          stage: 'pre-admission',
          retryable: false,
          hint: 'Submit background work through repl_execute with background:true.'
        },
        'Background execution must use the background admission path.'
      )
    }
    request = await this.admitExecutionRequest(request, signal)
    return this.sessionLifecycle.runProjectOperation(request, async (deletionSignal) => {
      assertNotebookCodeWithinLimit(request.code)
      const session = await this.sessionLifecycle.ensure(request)
      return this.executionOwner.executeControl(
        session,
        request,
        signal ? AbortSignal.any([signal, deletionSignal]) : deletionSignal,
        undefined,
        onExecutionSettled
      )
    })
  }

  async executeControlBackground(
    request: ExecuteNotebookControlRequest,
    transportSignal?: AbortSignal
  ): Promise<NotebookBackgroundRunReceipt> {
    if (!this.replBackgroundExecutionEnabled) {
      throw new NotebookBackgroundRunError(
        {
          code: 'NOTEBOOK_BACKGROUND_EXECUTION_DISABLED',
          stage: 'pre-admission',
          retryable: false,
          hint: 'Use foreground execution unless background execution is enabled.'
        },
        'Background execution is disabled.'
      )
    }
    if (transportSignal?.aborted) throw transportSignal.reason
    assertNotebookCodeWithinLimit(request.code)
    const controller = new AbortController()
    const cancelBeforeReceipt = (): void => controller.abort(transportSignal?.reason)
    transportSignal?.addEventListener('abort', cancelBeforeReceipt, { once: true })
    try {
      request = await this.admitExecutionRequest(request, controller.signal)
    } catch (error) {
      transportSignal?.removeEventListener('abort', cancelBeforeReceipt)
      throw error
    }
    let resolveReceipt!: (receipt: NotebookBackgroundRunReceipt) => void
    let rejectReceipt!: (error: unknown) => void
    const receiptPromise = new Promise<NotebookBackgroundRunReceipt>((resolve, reject) => {
      resolveReceipt = resolve
      rejectReceipt = reject
    })
    const projectId = resolveProjectId(request, this.options.projectId)
    let admittedRunId: string | undefined
    const completion = this.sessionLifecycle
      .runProjectOperation(request, async (deletionSignal) => {
        const session = await this.sessionLifecycle.ensure(request)
        return this.executionOwner.executeControl(
          session,
          request,
          AbortSignal.any([controller.signal, deletionSignal]),
          (admitted) => {
            admittedRunId = admitted.runId
            this.observeBackgroundAdmission(projectId, request.sessionId, admitted)
            transportSignal?.removeEventListener('abort', cancelBeforeReceipt)
            if (!this.backgroundRuns.has(admitted.runId)) {
              this.backgroundRuns.set(admitted.runId, {
                controller,
                completion,
                activity: this.backgroundRunActivity(projectId, request.sessionId, admitted)
              })
            }
            resolveReceipt(this.backgroundReceipt(projectId, request.sessionId, admitted))
          }
        )
      })
      .finally(() => transportSignal?.removeEventListener('abort', cancelBeforeReceipt))
    completion.catch((error) => {
      if (admittedRunId) return
      rejectReceipt(
        error instanceof NotebookBackgroundRunError
          ? error
          : new NotebookBackgroundRunError(
              {
                code:
                  typeof (error as { code?: unknown })?.code === 'string'
                    ? ((error as { code: string }).code ?? 'BACKGROUND_RUN_ADMISSION_FAILED')
                    : 'BACKGROUND_RUN_ADMISSION_FAILED',
                stage: 'pre-admission',
                retryable: Boolean(request.executionInvocationId),
                hint: request.executionInvocationId
                  ? 'Query background_run with this submissionIdentity before deciding whether to submit again.'
                  : 'No Run lookup identity is available, so this result cannot confirm whether a Run was accepted. Do not resubmit the same work; application-side recovery is required.',
                ...(request.executionInvocationId
                  ? { submissionIdentity: request.executionInvocationId }
                  : {})
              },
              error instanceof Error ? error.message : String(error)
            )
      )
    })
    const removeCompletedRun = (): void => {
      if (admittedRunId && this.backgroundRuns.get(admittedRunId)?.completion === completion) {
        this.backgroundRuns.delete(admittedRunId)
      }
    }
    void completion.then(removeCompletedRun, removeCompletedRun)
    return receiptPromise
  }

  // Compatibility facade for stateless shell execution. The owner deliberately admits calls without
  // a per-Session queue while the repository continues to serialize durable run writes.
  async executeShell(
    request: ExecuteShellRequest,
    signal?: AbortSignal
  ): Promise<NotebookShellResult> {
    this.assertManagedShellCommand(request)
    if (request.background) {
      throw new NotebookBackgroundRunError(
        {
          code: 'BACKGROUND_EXECUTION_REQUIRES_BACKGROUND_API',
          stage: 'pre-admission',
          retryable: false,
          hint: 'Submit background work through bash_execute with background:true.'
        },
        'Background execution must use the background admission path.'
      )
    }
    request = await this.admitExecutionRequest(request, signal, this.shellMemoryScope(request))
    const executed = await this.sessionLifecycle.runProjectOperation(
      request,
      async (deletionSignal) => {
        assertNotebookCodeWithinLimit(request.command)
        const session = await this.sessionLifecycle.ensure(request)
        const result = await this.executionOwner.executeShell(
          session,
          request,
          signal ? AbortSignal.any([signal, deletionSignal]) : deletionSignal
        )
        return {
          projectId: session.projectId,
          sessionId: session.sessionId,
          cwd: session.cwd,
          result
        }
      }
    )
    if (!this.options.requestShellFolderAccess || signal?.aborted) {
      return stripPrivateShellEvidence(executed.result)
    }
    const outcome = await this.requestShellFolderAccessSafely({
      projectId: executed.projectId,
      sessionId: executed.sessionId,
      runId: executed.result.runId,
      promptMessageId: request.provenanceContext?.promptMessageId,
      cwd: executed.cwd,
      shellRuntimeKind: request.shellRuntime?.kind ?? this.options.shellRuntimeBinding?.kind,
      result: executed.result,
      signal
    })
    const marker = formatShellFolderAccessMarker(outcome)
    const publicResult = stripPrivateShellEvidence(executed.result)
    return marker
      ? { ...publicResult, stderr: appendDiagnosticLine(publicResult.stderr, marker) }
      : publicResult
  }

  private async requestShellFolderAccessSafely(
    input: ShellFolderAccessRequest
  ): Promise<ShellFolderAccessOutcome> {
    if (!this.options.requestShellFolderAccess) return { status: 'skipped' }
    try {
      return await this.options.requestShellFolderAccess(input)
    } catch (error) {
      this.runtimeLogger.warn('Shell folder access approval failed; preserving shell result', {
        runId: input.runId,
        sessionId: input.sessionId,
        ...errorLogFields(error)
      })
      return { status: 'skipped' }
    }
  }

  private async appendDiagnosticToPersistedRun(
    projectId: string,
    sessionId: string,
    lane: NotebookLaneIdentity,
    runId: string,
    marker: string
  ): Promise<void> {
    try {
      const found = await this.repository.findRun(projectId, sessionId, lane, { runId })
      if (!found || found.run.text.stderr.includes(marker)) return
      const nextStderr = appendDiagnosticLine(found.run.text.stderr, marker)
      const nextOutputs = [...found.run.outputs]
      let updatedStream = false
      for (let index = nextOutputs.length - 1; index >= 0; index -= 1) {
        const output = nextOutputs[index]
        if (output?.type === 'stream' && output.name === 'stderr') {
          nextOutputs[index] = { ...output, text: appendDiagnosticLine(output.text, marker) }
          updatedStream = true
          break
        }
      }
      if (!updatedStream) {
        nextOutputs.push({ type: 'stream', name: 'stderr', text: appendDiagnosticLine('', marker) })
      }
      const nextPlain = [found.run.text.stdout, nextStderr].filter((text) => text.trim().length > 0)
      await this.repository.updateRun({
        projectId,
        sessionId,
        lane,
        run: {
          ...found.run,
          text: { ...found.run.text, stderr: nextStderr, plain: nextPlain },
          outputs: nextOutputs
        }
      })
      const liveSession = this.sessions.get(lane)
      if (liveSession) this.sessionLifecycle.notifyChanged(liveSession)
    } catch (error) {
      this.runtimeLogger.warn('Failed to append folder access marker to persisted background Run', {
        runId,
        ...errorLogFields(error)
      })
    }
  }

  private async flushDeferredBackgroundShellTerminal(runId: string | undefined): Promise<void> {
    if (!runId) return
    this.deferredBackgroundShellDeliveryRunIds.delete(runId)
    const deferredSource = this.deferredBackgroundShellTerminals.get(runId)
    this.deferredBackgroundShellTerminals.delete(runId)
    if (!deferredSource || !this.options.onBackgroundRunTerminal) return
    await this.options.onBackgroundRunTerminal(deferredSource).catch((error) => {
      this.runtimeLogger.error('Background Run delivery fact settlement failed', {
        ...errorLogFields(error),
        runId: deferredSource.sourceId
      })
    })
  }

  async executeShellBackground(
    request: ExecuteShellRequest,
    transportSignal?: AbortSignal
  ): Promise<NotebookBackgroundRunReceipt> {
    if (!this.shellBackgroundExecutionEnabled) {
      throw new NotebookBackgroundRunError(
        {
          code: 'NOTEBOOK_BACKGROUND_EXECUTION_DISABLED',
          stage: 'pre-admission',
          retryable: false,
          hint: 'Use foreground execution unless background execution is enabled.'
        },
        'Background execution is disabled.'
      )
    }
    this.assertManagedShellCommand(request)
    transportSignal?.throwIfAborted()
    assertNotebookCodeWithinLimit(request.command)
    const controller = new AbortController()
    const cancelBeforeReceipt = (): void => controller.abort(transportSignal?.reason)
    transportSignal?.addEventListener('abort', cancelBeforeReceipt, { once: true })
    try {
      request = await this.admitExecutionRequest(
        request,
        controller.signal,
        this.shellMemoryScope(request)
      )
    } catch (error) {
      transportSignal?.removeEventListener('abort', cancelBeforeReceipt)
      throw error
    }
    const backgroundRequest = { ...request, background: true }
    let resolveReceipt!: (receipt: NotebookBackgroundRunReceipt) => void
    let rejectReceipt!: (error: unknown) => void
    const receiptPromise = new Promise<NotebookBackgroundRunReceipt>((resolve, reject) => {
      resolveReceipt = resolve
      rejectReceipt = reject
    })
    const projectId = resolveProjectId(backgroundRequest, this.options.projectId)
    let admittedRunId: string | undefined
    let ownsBackgroundRun = false
    const completion = this.sessionLifecycle
      .runProjectOperation(backgroundRequest, async (deletionSignal) => {
        const session = await this.sessionLifecycle.ensure(backgroundRequest)
        const result = await this.executionOwner.executeShell(
          session,
          backgroundRequest,
          AbortSignal.any([controller.signal, deletionSignal]),
          (admitted) => {
            admittedRunId = admitted.runId
            ownsBackgroundRun =
              !this.backgroundRuns.has(admitted.runId) && admitted.status === 'queued'
            if (ownsBackgroundRun && this.options.requestShellFolderAccess) {
              this.deferredBackgroundShellDeliveryRunIds.add(admitted.runId)
            }
            this.observeBackgroundAdmission(projectId, backgroundRequest.sessionId, admitted)
            transportSignal?.removeEventListener('abort', cancelBeforeReceipt)
            if (!this.backgroundRuns.has(admitted.runId)) {
              this.backgroundRuns.set(admitted.runId, {
                controller,
                completion,
                activity: this.backgroundRunActivity(
                  projectId,
                  backgroundRequest.sessionId,
                  admitted
                )
              })
            }
            resolveReceipt(this.backgroundReceipt(projectId, backgroundRequest.sessionId, admitted))
          }
        )
        return {
          projectId: session.projectId,
          sessionId: session.sessionId,
          cwd: session.cwd,
          lane: session.lane,
          result
        }
      })
      .then(async (executed) => {
        const runId = executed.result.runId ?? admittedRunId
        if (
          !ownsBackgroundRun ||
          !this.options.requestShellFolderAccess ||
          controller.signal.aborted
        ) {
          return stripPrivateShellEvidence(executed.result)
        }
        const outcome = await this.requestShellFolderAccessSafely({
          projectId: executed.projectId,
          sessionId: executed.sessionId,
          runId,
          promptMessageId: backgroundRequest.provenanceContext?.promptMessageId,
          cwd: executed.cwd,
          shellRuntimeKind:
            backgroundRequest.shellRuntime?.kind ?? this.options.shellRuntimeBinding?.kind,
          result: executed.result,
          signal: controller.signal
        })
        const marker = formatShellFolderAccessMarker(outcome)
        if (marker && runId) {
          await this.appendDiagnosticToPersistedRun(
            executed.projectId,
            executed.sessionId,
            executed.lane,
            runId,
            marker
          )
        }
        const publicResult = stripPrivateShellEvidence(executed.result)
        return marker
          ? { ...publicResult, stderr: appendDiagnosticLine(publicResult.stderr, marker) }
          : publicResult
      })
      .finally(async () => {
        transportSignal?.removeEventListener('abort', cancelBeforeReceipt)
        if (ownsBackgroundRun) await this.flushDeferredBackgroundShellTerminal(admittedRunId)
      })
    completion.catch((error) => {
      if (!admittedRunId) {
        rejectReceipt(
          error instanceof NotebookBackgroundRunError
            ? error
            : new NotebookBackgroundRunError(
                {
                  code:
                    typeof (error as { code?: unknown })?.code === 'string'
                      ? ((error as { code: string }).code ?? 'BACKGROUND_RUN_ADMISSION_FAILED')
                      : 'BACKGROUND_RUN_ADMISSION_FAILED',
                  stage: 'pre-admission',
                  retryable: Boolean(backgroundRequest.executionInvocationId),
                  hint: backgroundRequest.executionInvocationId
                    ? 'Query background_run with this submissionIdentity before deciding whether to submit again.'
                    : 'No Run lookup identity is available, so this result cannot confirm whether a Run was accepted. Do not resubmit the same work; application-side recovery is required.',
                  ...(backgroundRequest.executionInvocationId
                    ? { submissionIdentity: backgroundRequest.executionInvocationId }
                    : {})
                },
                error instanceof Error ? error.message : String(error)
              )
        )
      }
    })
    const removeCompletedRun = (): void => {
      if (admittedRunId && this.backgroundRuns.get(admittedRunId)?.completion === completion) {
        this.backgroundRuns.delete(admittedRunId)
      }
    }
    void completion.then(removeCompletedRun, removeCompletedRun)
    return receiptPromise
  }

  private assertManagedShellCommand(request: ExecuteShellRequest): void {
    const mechanism = detachedShellMechanism(
      request.command,
      shellRuntimePlatform(
        request.shellRuntime ??
          this.options.shellRuntimeBinding ??
          defaultShellRuntimeBinding(this.options.platform),
        this.options.platform
      )
    )
    if (!mechanism) return
    throw new NotebookBackgroundRunError(
      {
        code: 'UNMANAGED_SHELL_BACKGROUND_BLOCKED',
        stage: 'pre-admission',
        retryable: false,
        hint: 'Remove the detached-process mechanism and submit the command with background:true.'
      },
      `Unmanaged Shell background mechanism ${mechanism} is not allowed.`
    )
  }

  async requestNetworkAccess(
    request: RequestNotebookNetworkAccessRequest,
    signal?: AbortSignal
  ): Promise<RequestNotebookNetworkAccessResult> {
    if (!request.recordId)
      return {
        hostname: '',
        status: 'blocked',
        message: 'A trusted sandbox block record ID is required. No access was granted.'
      }
    if (!this.options.processSandbox?.requestNetworkAccess) {
      return {
        hostname: request.hostname ?? '',
        status: 'unavailable',
        message:
          'Network access approval is unavailable for the current Notebook runtime. No user decision was requested and no access was granted.'
      }
    }
    return this.options.processSandbox.requestNetworkAccess({
      sessionId: request.sessionId,
      projectId: resolveProjectId(request),
      hostname: request.hostname ?? '',
      ...(request.recordId ? { recordId: request.recordId } : {}),
      reason: request.reason,
      ...(request.runtime ? { runtime: request.runtime } : {}),
      ...(request.command ? { command: request.command } : {}),
      ...(signal ? { signal } : {})
    })
  }

  // Read-only handoff projection for a fresh Agent context. A missing aggregate means Notebook was
  // never used (or was intentionally shut down for a Branch change), so this must not call
  // ensureSession(), load run.json, discover runtimes, or create an executor.
  peekHandoffContext(sessionId: string): NotebookHandoffContext | undefined {
    return this.sessionReadModel.peekHandoffContext(sessionId)
  }

  // Missing live ownership proves old bindings are unavailable; an epoch alone cannot prove
  // that a particular variable survived. Never restore history or start a kernel for this peek.
  isReplNamespaceUnavailable(projectId: string, sessionId: string, rootFrameId?: string): boolean {
    const lane = rootFrameId
      ? createRootNotebookLane(projectId, sessionId, rootFrameId)
      : this.sessionLifecycle.rootLane(sessionId, projectId)
    return this.sessions.get(lane)?.currentKernelEpochId('repl') === undefined
  }

  async runIndex(request: NotebookSessionRequest): Promise<ReplayRunIndex[]> {
    return this.sessionLifecycle.runProjectOperation(
      request,
      () =>
        this.repository.readSessionRunIndex(
          resolveProjectId(request, resolveProjectId(this.options)),
          request.sessionId
        ),
      false
    )
  }

  // Agent history reads use the repository's compact index directly. They deliberately do not call
  // sessionLifecycle.ensure(), so browsing a dormant Notebook never creates an executor or starts a
  // kernel process.
  async readAgentRunIndex(request: {
    projectId: string
    sessionId: string
  }): Promise<ReplayRunIndex[]> {
    return this.repository.withinHistoryRead(request.projectId, request.sessionId, () =>
      this.repository.readSessionRunIndex(request.projectId, request.sessionId)
    )
  }

  async readAgentRun(request: {
    projectId: string
    sessionId: string
    runId: string
  }): Promise<NotebookRunRecord | undefined> {
    return this.repository.withinHistoryRead(request.projectId, request.sessionId, () =>
      this.repository.readSessionRun(request.projectId, request.sessionId, request.runId)
    )
  }

  private async sessionForHistoryRead(
    request: NotebookSessionRequest,
    projectId: string
  ): Promise<RuntimeSession | undefined> {
    if (await isImportedResearchSession(this.options.dataRoot, projectId, request.sessionId))
      return undefined
    const session = await this.sessionLifecycle.ensure(request, true)
    // Project durable history only after the lane's binding commit settles, including reads
    // that arrived just before shutdown closed session creation admission.
    await this.runtimeBindingOwner.waitForWrites(notebookLaneKey(session.lane))
    await this.runTerminalization.reconcilePending(session)
    return session
  }

  private readHistory<T>(
    request: NotebookSessionRequest,
    read: (projectId: string) => Promise<T>
  ): Promise<T> {
    const projectId = resolveProjectId(request, resolveProjectId(this.options))
    return this.sessionLifecycle.runProjectOperation(
      request,
      () => this.repository.withinHistoryRead(projectId, request.sessionId, () => read(projectId)),
      false
    )
  }

  async runFigure(request: NotebookRunFigureRequest): Promise<string | null> {
    if (
      !request.runId ||
      !Number.isSafeInteger(request.outputIndex) ||
      request.outputIndex < 0 ||
      typeof request.mimeType !== 'string' ||
      !request.mimeType.startsWith('image/')
    )
      return null
    return this.readHistory(request, async (projectId) => {
      const session = await this.sessionForHistoryRead(request, projectId)
      return this.sessionReadModel.runFigure(
        session?.projectId ?? projectId,
        session?.sessionId ?? request.sessionId,
        request,
        session
      )
    })
  }

  async runEvidence(
    request: NotebookRunEvidenceRequest
  ): Promise<NotebookRunEvidenceSnapshot | null> {
    return this.readHistory(request, async (projectId) => {
      const session = await this.sessionForHistoryRead(request, projectId)
      return this.sessionReadModel.runEvidence(
        session?.projectId ?? projectId,
        session?.sessionId ?? request.sessionId,
        request.runId,
        session
      )
    })
  }

  async backgroundTasks(request: NotebookSessionRequest): Promise<NotebookBackgroundTaskSnapshot> {
    return this.readHistory(request, async (projectId) => {
      const session = await this.sessionForHistoryRead(request, projectId)
      return this.sessionReadModel.backgroundTasks(
        session?.projectId ?? projectId,
        session?.sessionId ?? request.sessionId,
        session
      )
    })
  }

  // Returns current live state plus the bounded recent run window used by renderer consumers.
  async state(
    request: NotebookSessionStateRequest
  ): Promise<NotebookSessionState & { runtimeBindings: NotebookRuntimeBindings }> {
    return this.readHistory(request, async (projectId) => {
      const requestedRunIds = request.runIds ?? []
      if (requestedRunIds.length > NOTEBOOK_STATE_TARGET_RUN_LIMIT) {
        throw new Error(
          `Notebook state accepts at most ${NOTEBOOK_STATE_TARGET_RUN_LIMIT} targeted run IDs per request.`
        )
      }
      if (
        request.historySummaryFrameId !== undefined &&
        Buffer.byteLength(request.historySummaryFrameId, 'utf8') >
          NOTEBOOK_STATE_HISTORY_FRAME_ID_LIMIT_BYTES
      ) {
        throw new Error(
          `Notebook state history summary Frame ID must not exceed ${NOTEBOOK_STATE_HISTORY_FRAME_ID_LIMIT_BYTES} UTF-8 bytes.`
        )
      }
      const runIds = [...new Set(requestedRunIds)]
      const historyLimit = request.historyLimit ?? NOTEBOOK_STATE_HISTORY_PAGE_LIMIT
      if (!Number.isSafeInteger(historyLimit) || historyLimit < 1 || historyLimit > 100)
        throw new Error('Notebook history limit must be 1-100.')
      if (request.historyBefore && !isNotebookRunCursor(request.historyBefore))
        throw new Error('Notebook state history cursor is invalid.')
      const historyByteLimit =
        request.previewHistory === true && request.historyBefore === undefined
          ? NOTEBOOK_PREVIEW_HISTORY_BYTES
          : undefined
      const session = await this.sessionForHistoryRead(request, projectId)
      if (!session) {
        return this.sessionReadModel.importedState(
          request,
          runIds,
          request.historySummaryFrameId,
          request.historyBefore,
          historyLimit,
          historyByteLimit,
          request.deferImages
        )
      }
      return this.sessionReadModel.state(
        session,
        runIds,
        request.historySummaryFrameId,
        request.historyBefore,
        historyLimit,
        historyByteLimit,
        request.deferImages
      )
    })
  }

  async inspectNamespace(request: NotebookNamespaceRequest): Promise<NotebookNamespaceSnapshot> {
    return this.sessionLifecycle.inspectNamespace(request)
  }

  // Resolves the durable reference for a session, preferring the live runtime session but falling
  // back to persisted run.json so notebook entries survive an app relaunch without re-running code.
  async getSessionReference(
    request: NotebookSessionRequest
  ): Promise<NotebookSessionReference | null> {
    return this.sessionReadModel.getSessionReference(request)
  }

  // Exports the .ipynb for the kernel the caller is currently viewing (tab = choose language).
  // Replaces the legacy "always use the dominant kernel" rule: a user on the R tab expects the
  // file to come back as `kernelspec.name='ir'`, and a user on the repl tab gets the .ipynb
  // scoped to whichever data kernel was most recently active when repl ran.
  async exportIpynb(request: ExportNotebookKernelRequest): Promise<ExportNotebookResult> {
    const file = await this.exportReader.readKernel(request)
    if (request.browserDownload) return { saved: true, download: true, file }
    if (this.options.saveIpynb) return this.options.saveIpynb(file.name, file.data)
    return saveIpynbWithDialog(file.name, file.data, this.options.translate)
  }

  // The "Download all" path: writes one .ipynb per data kernel that has runs to a directory the
  // user picks. Triggered by the secondary footer button when the session actually spans multiple
  // data kernels — a single-kernel session's "Download all" would be a confusing duplicate of the
  // main button, so the renderer gates the secondary button on `kindsWithRuns.has('python') && has('r')`.
  async exportIpynbAll(request: ExportNotebookAllRequest): Promise<ExportNotebookAllResult> {
    const files = await this.exportReader.readAll(request)
    if (request.browserDownload) {
      return {
        saved: true,
        download: true,
        files: files.map(({ kernel, name, data }) => ({ kernel, name, data }))
      }
    }
    if (this.options.saveIpynbAll) return this.options.saveIpynbAll(files)
    return saveIpynbAll(files, undefined, this.options.translate)
  }

  // Replaces one exact language/environment interpreter when a target is present. Omitting the target
  // preserves the historical session-wide restart for callers that intentionally restart every loop.
  // Both paths preserve cells and durable run history, report 'restarting' for affected kernels, and
  // clear only the termination evidence covered by the restart.
  async restart(request: NotebookRestartRequest): Promise<NotebookSessionState> {
    return this.sessionLifecycle.runProjectOperation(request, async () => {
      const hasLanguage = request.language !== undefined
      const hasEnvironment = request.environment !== undefined
      if (hasLanguage !== hasEnvironment) {
        throw new Error('Notebook restart language and environment must be provided together.')
      }

      let target: { language: NotebookLanguage | 'repl'; environment: string } | undefined
      if (request.kernel !== undefined) {
        if (request.kernel !== 'repl' || hasLanguage || hasEnvironment)
          throw new Error('Notebook control-kernel restart cannot include a data-kernel target.')
        target = { language: 'repl', environment: '' }
      }
      if (request.language !== undefined && request.environment !== undefined) {
        const language = parseNotebookLanguage(request.language)
        if (!request.environment.trim()) {
          throw new Error('Notebook restart environment must not be empty.')
        }
        target = {
          language,
          environment: resolveEnvName(language, request.environment)
        }
      }

      const admission = this.createExecutionAdmission()
      await admission.prepare('restart')
      admission.assertCurrent('restart')
      const session = await this.sessionLifecycle.ensure(request)

      if (!target) {
        const write = session.snapshot().activeWrite
        if (write) {
          session.abortCellWrite(write.cellId, write.writeId)
          this.sessionLifecycle.notifyChanged(session)
        }
      }

      if (target) {
        const { language, environment } = target
        const processKey = language === 'repl' ? 'repl' : dataProcessKey(language, environment)
        const isDefaultPython = processKey === dataProcessKey('python', DEFAULT_PY_ENV)
        const restoredKernelStatus = session.restoredKernelStatus()
        const statusBeforeRestart =
          session.kernelStatus(processKey) ??
          (isDefaultPython && restoredKernelStatus !== 'idle' ? restoredKernelStatus : undefined)
        const wasDurablyTerminated = session.hasDurableKernelTermination(processKey)
        const hasTargetState = statusBeforeRestart !== undefined || wasDurablyTerminated

        if (hasTargetState) {
          session.setKernelStatus(processKey, 'restarting')
          this.sessionLifecycle.notifyChanged(session)
        }

        const restartTransition = (async (): Promise<void> => {
          try {
            await session.drainExecution(processKey)
            await session.restartExecutorProcess(language, environment)
            if (hasTargetState) {
              await this.sessionLifecycle.persistKernelStatus(session, 'idle', processKey)
            }
            session.clearKernelTerminated(processKey)
            this.environmentOperations.clearRestartRecommendations(
              [processKey],
              this.restartRecommendationScope(session, processKey)
            )
          } catch (error) {
            if (hasTargetState) {
              const failureStatus =
                statusBeforeRestart === 'terminated' || wasDurablyTerminated
                  ? 'terminated'
                  : 'error'
              try {
                if (failureStatus === 'terminated' || isDefaultPython) {
                  await this.sessionLifecycle.persistKernelStatus(
                    session,
                    failureStatus,
                    processKey
                  )
                } else {
                  session.setKernelStatus(processKey, failureStatus)
                }
              } catch {
                // Keep the original restart failure while retaining the best available live state.
                session.setKernelStatus(processKey, failureStatus)
              }
            }
            this.sessionLifecycle.notifyChanged(session)
            throw error
          }
        })()
        session.blockKernelExecutionUntil(processKey, restartTransition)
        await restartTransition

        this.sessionLifecycle.notifyChanged(session)
        await this.runTerminalization.reconcilePending(session)
        return this.sessionReadModel.state(session)
      }

      // A restart respawns fresh loops, so any pending R-restart recommendation for this session's envs
      // is cleared. Snapshot the keys before teardown drops them from kernelStatuses.
      const envKeys = session.kernelProcessKeys()
      const statusesBeforeRestart = new Map(
        envKeys.map((processKey) => [processKey, session.kernelStatus(processKey)] as const)
      )

      envKeys.forEach((processKey) => session.setKernelStatus(processKey, 'restarting'))
      const restartingDocument = await this.repository.updateKernelStatus({
        projectId: session.projectId,
        sessionId: session.sessionId,
        lane: session.lane,
        status: 'restarting'
      })
      const hadDurableTerminations =
        session.hasUnknownDurableKernelTermination() ||
        (restartingDocument.kernel.terminatedKernelInstances?.length ?? 0) > 0
      this.sessionLifecycle.notifyChanged(session)

      const laneKey = notebookLaneKey(session.lane)
      const releaseShellFence = this.executionOwner.fenceShellRuns({ laneKey })
      try {
        const shell = await this.executionOwner.cancelShellRuns(
          { laneKey },
          new Error('Notebook Session is restarting.')
        )
        if (!shell.reaped) {
          throw new Error(
            'SHELL_CLEANUP_INCOMPLETE: Notebook restart requires verified Shell cleanup.'
          )
        }
        await session.restartExecutor(() => this.sessionLifecycle.createExecutor(session.lane))
        for (const key of envKeys) {
          this.environmentOperations.clearRestartRecommendations(
            [key],
            this.restartRecommendationScope(session, key)
          )
        }
        await this.repository.clearKernelTerminations({
          projectId: session.projectId,
          sessionId: session.sessionId,
          lane: session.lane,
          status: 'idle'
        })
        session.clearAllDurableKernelTerminations()
        envKeys.forEach((processKey) => session.setKernelStatus(processKey, 'idle'))
      } catch (error) {
        await this.repository.updateKernelStatus({
          projectId: session.projectId,
          sessionId: session.sessionId,
          lane: session.lane,
          status: hadDurableTerminations ? 'terminated' : 'error'
        })
        envKeys.forEach((processKey) =>
          session.setKernelStatus(
            processKey,
            statusesBeforeRestart.get(processKey) === 'terminated' ? 'terminated' : 'error'
          )
        )
        this.sessionLifecycle.notifyChanged(session)
        throw error
      } finally {
        releaseShellFence()
      }
      this.sessionLifecycle.notifyChanged(session)

      await this.runTerminalization.reconcilePending(session)
      return this.sessionReadModel.state(session)
    })
  }

  // Reads installed package metadata from the app-managed runtime bound to this session. The shared
  // env slot prevents the inventory scan from overlapping a package mutation, while still allowing
  // ordinary notebook runs to proceed. External runtimes are rejected because inventory capture must
  // execute their interpreter; notebookExecute provides the explicit execution approval for that case.
  async inspectPackages(request: InspectPackagesRequest): Promise<InspectPackagesResult> {
    return this.sessionLifecycle.runProjectOperation(request, () =>
      this.packageOperations.inspect(request)
    )
  }

  // Sessionless Python helpers share Notebook's policy and logical environment lock. The caller
  // resolves account identity before entering; the callback owns its child until it has closed.
  async assertPythonExecutionAllowed(
    environment: string | undefined,
    python: string
  ): Promise<void> {
    await this.ensureRecovered()
    const root = getRuntimeRoot(this.options.dataRoot)
    if (environment) {
      const prefix = envPrefix(root, environment, this.options.platform)
      this.assertPrefixRecoverable(prefix)
      if (environment === DEFAULT_PY_ENV && (await this.isDefaultEnvDisabled('python', root)))
        throw new Error('RUNTIME_DISABLED')
    }
    const enablement = await this.resolveRuntimeEnablement('python')
    let identity = python
    try {
      identity = realpathSync(python)
    } catch {
      /* Missing interpreters fail at launch. */
    }
    if (enablement?.enabled[identity] === false || enablement?.enabled[python] === false)
      throw new Error('RUNTIME_DISABLED')
    if (
      environment &&
      (this.repairPolicy.requirement('python', environment).required ||
        this.environmentOperations.isRepairBlocked(
          this.repairPolicy.blockKey('python', environment)
        ))
    )
      throw new Error('RUNTIME_REPAIR_REQUIRED')
  }

  withPythonExecution<T>(
    target: Readonly<{ runtimeRoot: string; python: string; environment?: string }>,
    operation: () => Promise<T>,
    signal?: AbortSignal
  ): Promise<T> {
    return withDataRootWrite(async () => {
      signal?.throwIfAborted()
      if (target.runtimeRoot !== getRuntimeRoot(this.options.dataRoot))
        throw new Error('RUNTIME_STALE')
      const execute = async (): Promise<T> => {
        signal?.throwIfAborted()
        await this.assertPythonExecutionAllowed(target.environment, target.python)
        signal?.throwIfAborted()
        return operation()
      }
      return target.environment
        ? this.environmentOperations.runShared('execution', target.environment, execute, signal)
        : execute()
    })
  }

  // Installs packages into the shared global environments (never inside a session/kernel). Resolves
  // the effective package mirror (configured override, else the region default) and forwards it as
  // installPackages' deps, so the conda/pip/CRAN install actually hits the configured mirror. Runs as
  // the exclusive writer of the target ENV's lock, so it drains and blocks every in-flight run on that
  // env — a pip/conda/CRAN install can never overlap a cell mid-import (§5, G2/D5). Installs into
  // DIFFERENT envs proceed concurrently (the lock is keyed by resolved env name, not language).
  async managePackages(request: InstallRequest, signal?: AbortSignal): Promise<InstallResult> {
    const manage = (): Promise<InstallResult> => this.packageOperations.manage(request, signal)
    if (request.projectId === undefined && request.sessionId === undefined) return manage()

    // Project admission is keyed only by project identity. InstallRequest intentionally keeps the
    // session fields optional because settings and repair flows can manage a global environment.
    let unconfirmed: { error: unknown; cleanup?: EnvironmentChildCleanup } | undefined
    return this.sessionLifecycle.runProjectOperation(
      request as NotebookSessionRequest,
      (releaseSignal) =>
        this.packageOperations.manage(
          request,
          signal ? AbortSignal.any([signal, releaseSignal]) : releaseSignal,
          (error) => {
            unconfirmed = { error, cleanup: environmentChildCleanup(error) }
          }
        ),
      true,
      {
        group: 'installer',
        kind: 'environment-install',
        hasLiveProcess: () => hasVerifiedRetainedInstaller(unconfirmed?.cleanup),
        hasPendingCleanup: () => unconfirmed?.cleanup !== undefined,
        cleanup: async (force) => {
          if (!unconfirmed) return { reaped: true }
          const cleanup = unconfirmed.cleanup
          if (force && cleanup) await forceCloseRetainedInstaller(cleanup)
          const stopped = await cleanup?.release()
          // The process cleanup can finish while the interrupted mutation remains quarantined.
          // Leave the runtime recovery record to its owner and report it separately from cleanup.
          if (stopped?.reaped)
            return { ...stopped, processesTerminated: true, environmentRecoveryRequired: true }
          return { ...stopped, reaped: false, error: unconfirmed.error }
        }
      }
    )
  }

  // Named-environment management (design D2), delegating to the injected provisioner-backed manager.
  // Only list returns the full current env set; remove REFUSES if any session currently has a live
  // executor process bound to that env name (locked decision — the on-disk env can't be rm-rf'd out
  // from under a running kernel). Mutations return bounded operation receipts, and create returns on
  // completion (progress streaming is out of scope).
  async manageEnvironments(
    request: ManageEnvironmentsRequest,
    signal?: AbortSignal
  ): Promise<ManageEnvironmentsResult> {
    return this.environmentManagement.manage(request, signal)
  }

  async importEnvironmentLock(input: {
    projectId?: string
    language: NotebookLanguage
    lock: NotebookEnvironmentLock
    lockChecksum: string
  }): Promise<{ environmentName: string; reused: boolean }> {
    return this.environmentManagement.importLock(input)
  }

  // Shuts down one session executor and removes its in-memory routing state.
  async shutdown(
    request: NotebookSessionRequest
  ): Promise<{ sessionId: string; status: 'shutdown' }> {
    return this.sessionLifecycle.shutdown(request)
  }

  async shutdownSession(sessionId: string): Promise<{ sessionId: string; status: 'shutdown' }> {
    return this.sessionLifecycle.shutdownSession(sessionId)
  }

  async shutdownProject(projectId: string): Promise<void> {
    return this.sessionLifecycle.shutdownProject(projectId)
  }

  async deleteProjectFileEvidence(projectId: string): Promise<void> {
    await deleteWorkingFileEvidenceProject(this.options.dataRoot, projectId)
  }

  async deleteSessionInputs(projectId: string, sessionId: string): Promise<void> {
    await Promise.all([
      deleteNotebookSessionInputs(this.options.dataRoot, projectId, sessionId),
      deleteNotebookSessionPromptInputs(this.options.dataRoot, projectId, sessionId)
    ])
  }

  async deleteProjectInputs(projectId: string): Promise<void> {
    await Promise.all([
      deleteNotebookProjectInputs(this.options.dataRoot, projectId),
      deleteNotebookProjectPromptInputs(this.options.dataRoot, projectId)
    ])
  }

  beginProjectDeletion(projectId: string): void {
    this.sessionLifecycle.beginProjectDeletion(projectId)
  }

  releaseProjectDeletion(projectId: string): void {
    this.sessionLifecycle.releaseProjectDeletion(projectId)
  }

  private scheduleKernelProcessRecovery(laneKey?: string): void {
    // Admissions can repeat while the OS is still checking an old process. Keep one task per
    // lane (or global scan), with a bounded backlog. Later admissions can try again.
    const scheduled = this.scheduledKernelProcessRecoveries
    if (
      this.kernelProcessRecoveryPauses > 0 ||
      this.kernelProcessRecoveryDisposed ||
      scheduled.has(laneKey) ||
      (laneKey !== undefined && scheduled.size >= 64)
    ) {
      return
    }
    const cleanup = this.kernelProcessRecoveryTail.then(async () => {
      if (scheduled.get(laneKey) !== cleanup) return
      await this.recoverKernelProcesses(laneKey)
    })
    scheduled.set(laneKey, cleanup)
    this.kernelProcessRecoveryTail = cleanup.finally(() => {
      if (scheduled.get(laneKey) === cleanup) scheduled.delete(laneKey)
    })
  }

  private async recoverKernelProcesses(laneKey?: string): Promise<void> {
    this.kernelProcessRecoveryRunning = true
    try {
      if (laneKey !== undefined) await this.kernelProcessLifecycle.ensureReadyForLane(laneKey)
      else await this.kernelProcessLifecycle.recover({ allowUnverifiedReceipts: true })
    } catch (error) {
      this.runtimeLogger.warn('Notebook kernel process recovery failed', {
        lane: laneKey ?? 'global',
        ...errorLogFields(error)
      })
    } finally {
      this.kernelProcessRecoveryRunning = false
    }
  }

  // Crash recovery (WS13): reconcile any runtime operation the previous process left in flight. Run at
  // app startup and refresh guarded startup blocks before new writes. For each journalled op: if a child
  // MIGHT still be running, BLOCK its target and leave the entry (recovery never signals the orphan);
  // only once the child is provably gone does it clean staging / verify the prefix / flag repair-required,
  // then clear the entry. Best-effort — a failure is logged and the entry retried next startup. The
  // download (staging cleanup), materialize (verify/rebuild the env prefix), and install (flag
  // repair-required) paths all populate the journal, so each reconcile action below is wired to a real effect.
  async recoverInterruptedOperations(): Promise<void> {
    if (this.runLifecycleRecoveryFailed) {
      this.runLifecycleRecovery = undefined
      this.runLifecycleRecoveryFailed = false
    }
    this.runLifecycleRecovery ??= (async () => {
      // Publish every startup recovery before yielding so new work cannot race any owner.
      const runRecovery = this.repository.recoverAllRunLifecycles()
      this.scheduleKernelProcessRecovery()
      const operationRecovery = this.recoveryCoordinator.recover()
      const shellRecovery = this.shellProcessOwnership.recover()
      const recoveries = [shellRecovery, runRecovery, operationRecovery] as const
      const [, recoveredRuns] = await Promise.all(recoveries).catch(async (error: unknown) => {
        // Preserve the first failure, but do not release retry while another owner mutates storage.
        await Promise.allSettled(recoveries)
        throw error
      })
      this.runtimeBindingOwner.invalidateDiscovery()
      if (this.options.onBackgroundRunTerminal) {
        await Promise.all(
          recoveredRuns.map(async ({ projectId, sessionId, run }) => {
            if (run.executionMode !== 'background' || !deliversNotebookResultToAgent(run)) return
            await this.options.onBackgroundRunTerminal!(
              notebookRunSourceRef({ projectId, sessionId }, run)
            ).catch((error) => {
              this.runtimeLogger.error('Recovered background Run delivery fact settlement failed', {
                ...errorLogFields(error),
                runId: run.runId,
                projectId,
                sessionId
              })
            })
          })
        )
      }
    })().catch((error: unknown) => {
      this.runLifecycleRecoveryFailed = true
      throw error
    })
    await this.runLifecycleRecovery
  }

  // Awaited by materialize/install before they touch a prefix, so startup recovery has finished
  // reconciling (cleaning staging, verifying prefixes, flagging repair) before new work begins. A no-op
  // once recovery has settled, and when recovery was never kicked off (e.g. tests). Public so the
  // startup env gate and UI provision/repair handlers can share the SAME barrier (they touch prefixes
  // too, not just materialize/install).
  recoveryStatus(): import('@aipoch/environment/contracts').NotebookRecoveryStatus {
    return this.recoveryCoordinator.status()
  }

  async ensureEnvironmentStatusReady(): Promise<void> {
    // Startup schedules kernel cleanup in the background. Reading status only needs the current
    // environment journal, independently of old kernel receipt settlement.
    if (this.runLifecycleRecovery) await this.recoverInterruptedOperations()
    await this.recoveryCoordinator.ensureReady()
  }

  async ensureRecovered(laneKey?: string): Promise<void> {
    if (this.runLifecycleRecovery) await this.recoverInterruptedOperations()
    this.scheduleKernelProcessRecovery(laneKey)
    await this.recoveryCoordinator.ensureReady()
  }

  // Throws if `prefix` is one recovery couldn't confirm free of a live orphan (see blockedPrefixes).
  // Called by every path that would WRITE an env prefix, so an unknown-liveness orphan actually blocks
  // the write this session instead of only leaving a journal entry for next boot.
  private assertPrefixRecoverable(prefix: string): void {
    if (this.isPrefixRecoveryBlocked(prefix)) {
      throw new Error(
        `RUNTIME_RECOVERY_BLOCKED: a previous operation on "${prefix}" was interrupted and its worker ` +
          'process could not be confirmed stopped, so writing this environment now could corrupt it. ' +
          'Use Recheck in Settings → Runtimes. If the block remains, wait for the old worker to exit. ' +
          'Restarting the app does not prove that the worker stopped.'
      )
    }
  }

  // Whether the app-managed default env for a language is currently recovery-blocked (see above). Public
  // so the env-IPC UI provision/repair handlers — which build the default env via the provisioner, not
  // through this service — can refuse before touching that prefix.
  isDefaultEnvRecoveryBlocked(language: NotebookLanguage): boolean {
    const prefix = envPrefix(
      getRuntimeRoot(this.options.dataRoot),
      language === 'r' ? DEFAULT_R_ENV : DEFAULT_PY_ENV,
      this.options.platform
    )
    return this.isPrefixRecoveryBlocked(prefix)
  }

  // Whether an arbitrary env prefix is recovery-blocked. Injected into the provisioner (ipc.ts) so its
  // startup restore/upgrade/repair and named create self-refuse a possibly-live prefix — the guarantee
  // the barrier alone didn't give the startup gate. Keyed by real prefix, matching blockedPrefixes.
  // A corrupt journal blocks EVERY prefix, not just a specific one:
  // an unreadable journal means we can't rule out an orphan writing an arbitrary (including named) env.
  // A force Reset can exempt ONE prefix from that global block (corruptResetAllowlist) so it rebuilds
  // while the others stay blocked; the explicit per-prefix block (blockedPrefixes) still applies to it.
  isPrefixRecoveryBlocked(prefix: string): boolean {
    return this.recoveryCoordinator.isPrefixBlocked(prefix)
  }

  // Drops the in-memory recovery block for a prefix. Called by an EXPLICIT user recovery (repair with
  // force, wired via ipc.ts) so a quarantined runtime can be reset. The provisioner also clears the
  // retained journal record + sidecar for the prefix, so the quarantine won't re-arm next startup.
  clearRecoveryBlock(prefix: string): void {
    this.recoveryCoordinator.clearPrefixBlock(prefix)
  }

  // Drops the in-memory recovery block for a runtime ID. An interrupted INSTALL blocks the bound
  // runtimeId (not a prefix), so a prefix-only Reset would rebuild the env yet still leave bound
  // sessions rejected by blockedRuntimeIds until the next restart. The provisioner's Reset collects the
  // runtimeIds of the retained install records for the reset prefix and clears them here too.
  clearRuntimeRecoveryBlock(runtimeId: string): void {
    this.recoveryCoordinator.clearRuntimeBlock(runtimeId)
  }

  hasUnreapedKernelProcesses(environment: string): boolean {
    return this.kernelProcessLifecycle.hasReceiptsForEnvironment(environment)
  }

  private hasUnsettledKernelCleanup(environment: string): boolean {
    // Installers can run alongside current idle interpreters. A detached or previous-owner
    // interpreter may still be executing outside the environment lease.
    const activeEpochIds = new Set<string>()
    for (const session of this.sessions.values()) {
      for (const process of session.monitoredProcesses()) {
        if (
          process.kernelEpochId &&
          session.currentKernelEpochId(process.processKey) === process.kernelEpochId &&
          (process.status === 'idle' || process.status === 'running')
        ) {
          activeEpochIds.add(process.kernelEpochId)
        }
      }
    }
    return this.kernelProcessLifecycle.hasReceiptsForEnvironment(environment, { activeEpochIds })
  }

  async prepareRuntimeRepair(
    language: NotebookLanguage,
    target: ExplicitRuntimeRepairTarget
  ): Promise<void> {
    const environment = this.defaultEnvNameFor(language)
    let binding: InternalRuntimeBinding | undefined
    if (target.kind === 'default-environment') {
      if (target.environmentName !== environment) {
        throw new Error(
          `The selected runtime is no longer the app-managed ${language} default. Recheck runtimes and try again.`
        )
      }
      if (
        !this.isDefaultEnvRecoveryBlocked(language) &&
        !this.repairPolicy.requirement(language, environment).required
      ) {
        throw new Error(
          `The selected runtime is no longer the app-managed ${language} default. Recheck runtimes and try again.`
        )
      }
    } else {
      binding = await this.runtimeBindingOwner.requireManagedDefault(language, target.runtimeId)
    }
    if (
      this.kernelProcessLifecycle.hasReceiptsForEnvironment(environment, {
        previousOwnerOnly: true
      })
    )
      throw new Error('Notebook processes using this environment could not be stopped.')
    await this.runtimeRepair.prepareExplicitRepair(language, binding)
  }

  // Called only after the explicit UI Runtime Reset has rebuilt and verified the managed default env.
  // This is deliberately separate from managePackages(): an ordinary install may clear an
  // interrupted-install marker, but it must never release a protected-identity quarantine.
  async completeRuntimeRepair(language: NotebookLanguage): Promise<void> {
    this.runtimeBindingOwner.invalidateDiscovery(language)
    const replacement = await this.runtimeBindingOwner.requireManagedDefault(language)
    await this.runtimeRepair.completeExplicitRepair(language, replacement)
    this.runtimeBindingOwner.invalidateDiscovery(language)
  }

  // Releases ONE prefix from the global corrupt-journal write barrier. Called by a force Reset (via the
  // provisioner's clearQuarantine) after it has moved that env's corrupt journal aside. A corrupt journal
  // means we can't know which env had in-flight work, so resetting Python must NOT unblock R, named, and
  // external targets — they stay blocked (recoveryCorrupt still true) until their own Reset or a restart
  // (which re-reads the now-absent journal and clears the barrier entirely). The user accepted the risk
  // for the prefix they explicitly reset, and only that prefix. Idempotent.
  clearCorruptRecoveryBlock(prefix: string): void {
    this.recoveryCoordinator.allowCorruptReset(prefix)
  }

  // Records, in THIS process, that a prefix write failed with a child we could not confirm stopped — a
  // worker MAY still be writing it. Blocks it immediately so an in-session retry can't begin() a second
  // concurrent op onto the same prefix (the retained journal record only guards the next boot), AND marks
  // it live-unconfirmed so a force Reset this session refuses to delete it out from under that orphan.
  // Injected into the provisioner as blockPrefix (ipc.ts), and called directly by the install path.
  blockPrefixRecovery(prefix: string): void {
    this.recoveryCoordinator.markLiveUnconfirmed(prefix)
  }

  // True when a write in THIS process left `prefix` with a child that could not be confirmed stopped (see
  // blockPrefixRecovery). The provisioner consults this (injected) in clearQuarantine to REFUSE a force
  // Reset that would otherwise delete + rebuild the prefix while that orphan may still be writing it. It
  // is only the PER-PROCESS view: it goes false after a restart, but that does NOT by itself authorize a
  // Reset — an app restart does not prove a reparented orphan exited. On the next launch, recovery re-gates
  // from the DURABLE journal/sidecar and clears the block only once the child is provably gone (pid ESRCH /
  // reused) or, for a no-PID orphan, a Linux machine-reboot proof (boot_id changed).
  isPrefixLiveUnconfirmed(prefix: string): boolean {
    return this.recoveryCoordinator.isPrefixLiveUnconfirmed(prefix)
  }

  // Runs fn under the SAME exclusive per-env lease that package installs use, so a
  // default-env materialize/repair/upgrade in the provisioner serializes with an install into that env
  // instead of racing it on a separate lock. Injected into the provisioner as withPrefixLock (ipc.ts).
  // Keyed by env NAME, matching managePackages/named-env create/remove. The provisioner only calls this
  // from its top-level entries (never re-entrantly), so it cannot deadlock against itself.
  withEnvLock<T>(envName: string, fn: () => Promise<T>): Promise<T> {
    return this.environmentOperations.runMutation(envName, fn)
  }

  // Shuts down every live interpreter, used by app-level cleanup paths. Returns { reaped }: true only
  // when every kernel tree was cleanly reaped, so the update-install gate can refuse to trigger the
  // NSIS uninstall while a kernel may still hold file handles under the install dir.
  async shutdownAll(options?: {
    legacyShellRecoveryToken?: string
    afterShutdown?: () => Promise<void>
  }): Promise<{
    reaped: boolean
    legacyShellRecovery?: { token: string; count: number }
  }> {
    this.kernelProcessRecoveryPauses++
    // Discard queued scans and drain the in-flight scan alongside the current Session teardown.
    this.scheduledKernelProcessRecoveries.clear()
    if (
      this.kernelProcessRecoveryPauses === 1 &&
      !this.kernelProcessRecoveryDisposed &&
      !this.kernelProcessRecoveryRunning &&
      this.kernelProcessLifecycle.hasReceipts()
    ) {
      // A termination proof can arrive after the previous scan and without another Notebook run.
      this.kernelProcessRecoveryTail = this.kernelProcessRecoveryTail.then(() =>
        this.recoverKernelProcesses()
      )
    }
    const kernelRecovery = this.kernelProcessRecoveryTail
    const releaseFence = this.executionOwner.fenceShellRuns({ global: true })
    try {
      const shellShutdown = this.executionOwner.cancelShellRuns(
        {},
        new Error('Notebook runtime is shutting down.')
      )
      const sessionShutdown = this.sessionLifecycle.shutdownAll(
        options?.afterShutdown
          ? async () => {
              const [shell] = await Promise.all([shellShutdown, kernelRecovery])
              if (!shell.reaped)
                throw new Error(
                  'Shell processes could not be stopped. Folder policy was not changed.'
                )
              if (this.kernelProcessLifecycle.hasReceipts())
                throw new Error(
                  'Notebook processes could not be stopped. Folder policy was not changed.'
                )
              if (this.shellProcessOwnership.hasReceipts())
                await this.shellProcessOwnership.recover()
              await this.repository.checkpointPendingRuns()
              await options.afterShutdown!()
            }
          : undefined
      )
      const [shellResult, sessionResult, kernelResult] = await Promise.allSettled([
        shellShutdown,
        sessionShutdown,
        kernelRecovery
      ])
      if (shellResult.status === 'rejected') throw shellResult.reason
      if (sessionResult.status === 'rejected') throw sessionResult.reason
      if (kernelResult.status === 'rejected') throw kernelResult.reason
      const shell = shellResult.value
      const sessions = sessionResult.value
      const kernelRecoveryReaped = !this.kernelProcessLifecycle.hasReceipts()
      if (!options?.afterShutdown && shell.reaped && sessions.reaped && kernelRecoveryReaped)
        await this.repository.checkpointPendingRuns()
      if (
        shell.reaped &&
        sessions.reaped &&
        kernelRecoveryReaped &&
        options?.legacyShellRecoveryToken
      ) {
        try {
          this.shellProcessOwnership.archiveLegacyLaunches(options.legacyShellRecoveryToken)
        } catch {
          return {
            reaped: false,
            legacyShellRecovery: this.shellProcessOwnership.getLegacyRecovery()
          }
        }
      }
      const shellRecoveryReaped =
        shell.reaped && !this.shellProcessOwnership.hasReceipts()
          ? true
          : await this.shellProcessOwnership
              .recover()
              .then(() => true)
              .catch(() => false)
      return {
        reaped: shell.reaped && shellRecoveryReaped && sessions.reaped && kernelRecoveryReaped,
        ...(!shellRecoveryReaped && shell.reaped && sessions.reaped
          ? { legacyShellRecovery: this.shellProcessOwnership.getLegacyRecovery() }
          : {})
      }
    } finally {
      // shutdownAll is reusable when an update/migration is cancelled.
      releaseFence()
      this.kernelProcessRecoveryPauses--
      this.idleReclamation.refresh()
    }
  }

  // Permanently closes process-owned recovery work before the final kernel teardown. Unlike
  // shutdownAll(), this is terminal: quit/relaunch and module disposal use it, while update and data-root
  // migration gates retain the reusable shutdown contract so a refused/cancelled flow can resume work.
  dispose(): Promise<{ reaped: boolean }> {
    if (this.disposalPromise) return this.disposalPromise
    this.kernelProcessRecoveryDisposed = true
    this.scheduledKernelProcessRecoveries.clear()
    const kernelRecovery = this.kernelProcessRecoveryTail
    this.memoryPolicyDisposed = true
    this.memoryPolicyUnsubscribe?.()

    // Close the terminal admission boundary before any asynchronous teardown starts. Existing holders
    // are released and queued acquisitions reject, so no package/environment operation can begin after
    // application disposal has crossed this point.
    this.environmentOperations.dispose()
    this.executionOwner.fenceShellRuns({ global: true })
    this.sessionLifecycle.beginDisposal()
    const idleDisposal = this.idleReclamation.dispose()
    // Mark recovery disposed first, but do not let slow startup filesystem reconciliation consume the
    // quit budget before kernel teardown even starts. Await both so non-quit module disposal still leaves
    // no recovery work behind once this terminal operation resolves.
    const recoveryDisposal = this.recoveryCoordinator.dispose()
    const shellDisposal = this.executionOwner
      .cancelShellRuns({}, new Error('Notebook runtime is shutting down.'))
      .then(
        (shell) =>
          shell.reaped && !this.shellProcessOwnership.hasReceipts()
            ? true
            : this.shellProcessOwnership.recover().then(
                () => true,
                () => false
              ),
        async (error: unknown) => {
          try {
            await this.shellProcessOwnership.recover()
          } catch (recoveryError) {
            throw new AggregateError(
              [error, recoveryError],
              'Notebook cleanup failed after Shell cancellation failed.'
            )
          }
          throw error
        }
      )
    const sessionDisposal = this.sessionLifecycle.dispose()
    const disposal = Promise.allSettled([
      shellDisposal,
      sessionDisposal,
      kernelRecovery,
      recoveryDisposal,
      idleDisposal
    ])
      .then(async (results) => {
        const failures = results
          .filter((result): result is PromiseRejectedResult => result.status === 'rejected')
          .map((result) => result.reason)
        if (failures.length === 1) throw failures[0]
        if (failures.length > 1) {
          throw new AggregateError(
            failures,
            'Multiple notebook runtime resources failed to dispose.'
          )
        }
        const [shell, sessions] = results
        const result = {
          reaped:
            shell.status === 'fulfilled' &&
            shell.value &&
            sessions.status === 'fulfilled' &&
            sessions.value.reaped &&
            !this.kernelProcessLifecycle.hasReceipts()
        }
        if (result.reaped) await this.repository.checkpointPendingRuns()
        return result
      })
      .finally(async () => {
        const policy = await this.memoryPolicyPromise?.catch(() => undefined)
        this.memoryPolicyUnsubscribe?.()
        policy?.dispose?.()
      })
    this.disposalPromise = disposal
    return disposal
  }

  // Lists sessions with a cell mid-execution, for the pre-migration active-session warning.
  getActiveNotebookSessions(): { projectId: string; sessionId: string }[] {
    return this.sessionLifecycle.activeSessions()
  }

  // True while any Notebook workload may read or write the shared workload cache: live or pending
  // kernels and shells, external reproductions, and tracked package/provision/execution operations.
  hasWorkloadCacheActivity(): boolean {
    return (
      this.ownedResources().length > 0 || this.environmentOperations.snapshot().active.length > 0
    )
  }

  // Main-only original-owner handles; never serialized into Notebook or Session packages.
  ownedResources(scope: { projectId?: string; sessionId?: string } = {}): NotebookOwnedResource[] {
    return [
      ...this.sessionLifecycle.resources(scope),
      ...(this.shellProcess.resources?.() ?? []).filter(
        (resource) =>
          (scope.projectId === undefined || resource.projectId === scope.projectId) &&
          (scope.sessionId === undefined || resource.sessionId === scope.sessionId)
      ),
      ...(this.options.externalNotebookResources?.(scope) ?? [])
    ]
  }

  // Purely in-memory Project projection for renderer monitoring. Dormant Sessions have no kernel
  // status entries and disk-backed Notebook state is deliberately outside this interface.
  getProjectActivity(request: NotebookProjectActivityRequest): NotebookProjectActivity {
    const kernels: NotebookProjectActivity['kernels'][number][] = []
    for (const session of this.sessions.values()) {
      if (session.projectId !== request.projectId) continue
      for (const [processKey, status, lastActivityAt] of session.kernelActivityEntries()) {
        if (
          status !== 'starting' &&
          status !== 'idle' &&
          status !== 'running' &&
          status !== 'restarting'
        ) {
          continue
        }
        if (processKey === 'repl') {
          kernels.push({
            projectId: session.projectId,
            sessionId: session.sessionId,
            processKey,
            kind: 'repl',
            status,
            lastActivityAt
          })
          continue
        }
        const separator = processKey.indexOf(':')
        kernels.push({
          projectId: session.projectId,
          sessionId: session.sessionId,
          processKey,
          kind: processKey.slice(0, separator) === 'r' ? 'r' : 'python',
          environment: processKey.slice(separator + 1),
          status,
          lastActivityAt
        })
      }
    }
    const backgroundRuns = Array.from(this.backgroundRuns.values(), ({ activity }) => activity)
      .filter((activity) => activity.projectId === request.projectId)
      .sort((left, right) => left.acceptedAt - right.acceptedAt)
    const executionRefusals = this.executionIntents.submissionRefusals(request.projectId)
    return {
      kernels,
      backgroundRuns,
      ...(executionRefusals.length ? { executionRefusals } : {})
    }
  }
}

export { NotebookControlCompletionCapturedError } from './execution-owner'
export {
  NotebookRuntimeService,
  projectNotebookMemoryPolicyState,
  resolveDefaultExecutorOptions,
  resolveLoopScriptPaths
}
export type {
  InspectPackagesRequest,
  InspectPackagesResult,
  NotebookControlResult,
  NotebookEnvironmentManager,
  NotebookExecutionRequest,
  NotebookExecutionResult,
  NotebookExecutor,
  NotebookExecutorLifecycleCallbacks,
  NotebookHandoffContext,
  NotebookMemoryRejectionContext,
  NotebookRuntimeServiceCallbacks,
  NotebookRuntimeServiceOptions,
  NotebookShellResult
}
