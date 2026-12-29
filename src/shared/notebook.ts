import type {
  NotebookEnvironmentManifest as EnvironmentManifest,
  NotebookLiveEnvironmentOverlay as EnvironmentOverlay,
  NotebookRunEnvironmentCapture,
  NotebookRunEnvironmentLockCapture
} from '@aipoch/environment/contracts'
import type { NotebookExecutionContext } from '@aipoch/reproducibility/execution-context'
import { z } from 'zod'
import type { GrantedLocalRoot } from './local-fs'
import type { NotebookLanguage } from './notebook-language-contract'
import { NOTEBOOK_LANGUAGES } from './notebook-language-contract'
export { NOTEBOOK_LANGUAGES, type NotebookLanguage } from './notebook-language-contract'
export type NotebookEnvironmentManifest = EnvironmentManifest<NotebookExecutionContext>
export type NotebookLiveEnvironmentOverlay = EnvironmentOverlay<NotebookExecutionContext>

import {
  defineApplicationCommandContract,
  validationCodec,
  type RuntimeCodec
} from './application-command-contract'
import type { ArtifactFile } from './artifacts'
import type { ExecutionFileEvidenceSummary } from './execution-file-evidence'
import type { NotebookExecutionRefusal } from './execution-recovery'
import type { NotebookRuntimeBindings } from './notebook-runtime'
import type { OptionalProjectIdScope, ProjectIdScope } from './project-scope'

export const NOTEBOOKS_DIR = 'notebooks'
export const NOTEBOOK_INPUTS_DIR = 'inputs'
export const MAX_NOTEBOOK_INPUT_FILENAME_BYTES = 255
export const NOTEBOOK_INPUT_DIGEST_LENGTH = 64
export const NOTEBOOK_RUN_FILE = 'run.json'
export const NOTEBOOK_RUN_CONNECTOR_ATTEMPT_LIMIT = 256
// Execution authorization canonicalizes omitted control/shell deadlines to the same defaults used
// by the MCP schema and process owner. These are runtime constants, not persisted schema fields.
export const NOTEBOOK_REPL_DEFAULT_TIMEOUT_MS = 30 * 60 * 1_000 + 15_000
export const NOTEBOOK_SHELL_DEFAULT_TIMEOUT_MS = 300_000

export type NotebookShellCommandLanguage = 'bash' | 'powershell'

export type ShellRuntimeBinding =
  | Readonly<{
      kind: 'powershell'
      version: '5.1' | '7.6'
    }>
  | Readonly<{
      kind: 'native-posix'
      shell: string
    }>
  | Readonly<{
      kind: 'wsl2-bash'
      profileId: string
      distro: string
      user: string
    }>

// Identifies whether a run was initiated by the agent or by the user terminal.
export type NotebookRunSource = 'agent' | 'user'

// Exact app-local dispatch methods corresponding to the three approval-gated Notebook MCP tools.
export type NotebookExecutionRpcMethod = 'execute' | 'executeControl' | 'executeShell'

export type RequestNotebookNetworkAccessRequest = NotebookSessionRequest & {
  recordId?: string
  hostname: string
  port?: number
  protocol?: 'http' | 'https'
  reason: string
  runtime?: 'python' | 'r' | 'repl' | 'bash'
  command?: string
}

export type RequestNotebookNetworkAccessResult = Readonly<{
  hostname: string
  port?: number
  protocol?: 'http' | 'https'
  scope?: 'once' | 'project' | 'global'
  status:
    | 'alreadyAllowed'
    | 'allowedOnce'
    | 'projectAllowed'
    | 'alwaysAllowed'
    | 'denied'
    | 'blocked'
    | 'unavailable'
  decisionSource?:
    'missing-command-context' | 'aborted' | 'user-decision' | 'approval-surface-unavailable'
  message?: string
}>

// Distinguishes regular notebook cells from terminal submissions in the same history.
export type NotebookRunInputKind = 'cell' | 'terminal'

// Mirrors the lifecycle of one persisted execution record in run.json. 'interrupted' = the process
// died (crash / force-quit) while the run was in flight — reconciled from a stale 'running' on the
// next startup. 'cancelled' = the run was deliberately aborted (e.g. a force-stop disable).
export type NotebookRunStatus =
  'queued' | 'running' | 'completed' | 'failed' | 'timeout' | 'interrupted' | 'cancelled'

export type NotebookBackgroundRunReceipt = Readonly<{
  runId: string
  executionType: 'python-notebook-run' | 'r-notebook-run' | 'javascript-repl' | 'shell-command'
  projectId: string
  sessionId: string
  status: NotebookRunStatus
  acceptedAt: number
  lifecycleScope: 'app-process'
  submissionIdentity: string
  shellConcurrency?: Readonly<{ limit: number; slot?: number }>
}>

export type NotebookBackgroundRunResult = Readonly<{
  receipt: NotebookBackgroundRunReceipt
  run: NotebookRunSummary
  // Present on Agent queries. Terminal results report whether this query suppressed the fallback
  // or automatic delivery was already committed; non-terminal snapshots remain `pending`.
  followUpDelivery?: 'pending' | 'suppressed' | 'committed'
}>

export type DirectNotebookExecutionStatus = Readonly<{
  requestId: string
  status: 'starting' | 'waiting_for_user' | 'failed' | 'unconfirmed'
  interactionId?: string
  code?: 'notebook_review_declined' | 'notebook_execution_admission_failed'
  reasonCode?: 'notebook_runtime_selection_required'
  next?: {
    action: 'list_notebook_runtimes'
    arguments: { language: NotebookLanguage }
  }
}>

export type NotebookBackgroundRunErrorDetail = Readonly<{
  code: string
  stage: 'pre-admission' | 'query' | 'cancel'
  retryable: boolean
  hint: string
  runId?: string
  submissionIdentity?: string
}>

export class NotebookBackgroundRunError extends Error {
  readonly name = 'NotebookBackgroundRunError'

  constructor(
    readonly detail: NotebookBackgroundRunErrorDetail,
    message: string
  ) {
    super(message)
  }
}

export type NotebookBackgroundRunLookupRequest = NotebookSessionRequest & {
  runId?: string
  submissionIdentity?: string
  // The authenticated local RPC bridge overwrites this with its capability-bound Agent Frame.
  // Renderer Session management supplies the frame recorded on the selected Run.
  agentFrameId?: string
}

export type NotebookRunProvenanceContext = {
  rootFrameId: string
  agentFrameId: string
  messageBranchId: string
  runtimeSegmentId: string
  promptMessageId: string
  originMessageId?: string
}
export const notebookLanguageSchema = z.enum(NOTEBOOK_LANGUAGES)

export const parseNotebookLanguage = (value: unknown): NotebookLanguage => {
  const parsed = notebookLanguageSchema.safeParse(value)
  if (!parsed.success) {
    throw new Error('Notebook language must be python or r.')
  }
  return parsed.data
}

export const parseOptionalNotebookLanguage = (value: unknown): NotebookLanguage | undefined => {
  if (value == null) return undefined
  return parseNotebookLanguage(value)
}

// JSON RPC encodes omitted optional slots as null. Drop trailing nulls so cancel() and
// provision/repair without an operation id stay valid, while a null required language still fails.
const omitTrailingNull = (value: unknown): unknown => {
  if (!Array.isArray(value)) return value
  const args = [...value]
  while (args.length > 0 && args[args.length - 1] === null) args.pop()
  return args
}

const parsedArgs = <Args extends readonly unknown[]>(schema: z.ZodType<Args>): RuntimeCodec<Args> =>
  Object.freeze({
    parse: (value: unknown): Args => schema.parse(omitTrailingNull(value))
  })

const languageAndOptionalOperationId = parsedArgs(
  z.union([z.tuple([notebookLanguageSchema]), z.tuple([notebookLanguageSchema, z.string()])])
)

const repairArgs = parsedArgs(
  z.union([
    z.tuple([notebookLanguageSchema, z.string().min(1)]),
    z.tuple([notebookLanguageSchema, z.string().min(1), z.string()])
  ])
)

export const notebookEnvironmentApplicationCommandContracts = Object.freeze({
  provision: defineApplicationCommandContract(
    languageAndOptionalOperationId,
    validationCodec(z.undefined())
  ),
  repair: defineApplicationCommandContract(repairArgs, validationCodec(z.undefined())),
  cancel: defineApplicationCommandContract(
    parsedArgs(z.union([z.tuple([]), z.tuple([notebookLanguageSchema])])),
    validationCodec(z.undefined())
  )
})

// Identifies which kernel produced a run: python/r are analysis cells, repl/bash are
// control-plane/shell.
export type NotebookKernelKind = 'python' | 'r' | 'repl' | 'bash'
export type NotebookPersistentKernelKind = Exclude<NotebookKernelKind, 'bash'>

export type NotebookInputAssociation = 'turn-attached' | 'resolver-accessed'
export type NotebookInputAccessEvidence = 'resolver' | 'file-evidence'

// Path-independent immutable input identity captured from the trusted main-process registry. The
// storage key is persisted only in run.json/evidence; summaries returned to agents and renderers omit
// it and resolve previews through main-process IPC.
export type NotebookRunInputFile = {
  inputFileVersionId: string
  sourceKind: 'upload-version' | 'artifact-version'
  sourceFileId: string
  sourceVersionNumber?: number
  sourceCreatedAt?: string
  sourceProjectId: string
  sourceSessionId: string
  filename: string
  contentType?: string
  sizeBytes: number
  checksum: string
  storageKey: string
  association: NotebookInputAssociation
  accessEvidence?: NotebookInputAccessEvidence
}

export type NotebookInputFileSummary = Omit<NotebookRunInputFile, 'storageKey'>

// Transient model-facing projection of one exact Notebook input Version. The relative path is
// materialized under the current Notebook data directory and is never persisted in run history.
export type NotebookPromptInput = Pick<
  NotebookRunInputFile,
  'sourceKind' | 'inputFileVersionId' | 'filename'
> & {
  notebookPath: string
}

export type NotebookInputPreviewIdentity = {
  projectId: string
  sourceKind: NotebookRunInputFile['sourceKind']
  sourceFileId: string
  inputFileVersionId: string
}

const NOTEBOOK_INPUT_PREVIEW_PREFIX = 'notebook-input:'

export const createNotebookInputPreviewKey = (identity: NotebookInputPreviewIdentity): string =>
  `${NOTEBOOK_INPUT_PREVIEW_PREFIX}${encodeURIComponent(
    JSON.stringify([
      identity.projectId,
      identity.sourceKind,
      identity.sourceFileId,
      identity.inputFileVersionId
    ])
  )}`

export const parseNotebookInputPreviewKey = (key: string): NotebookInputPreviewIdentity => {
  if (!key.startsWith(NOTEBOOK_INPUT_PREVIEW_PREFIX)) {
    throw new Error('Invalid Notebook input preview key.')
  }
  const parsed = JSON.parse(
    decodeURIComponent(key.slice(NOTEBOOK_INPUT_PREVIEW_PREFIX.length))
  ) as unknown
  if (
    !Array.isArray(parsed) ||
    parsed.length !== 4 ||
    parsed.some((value) => typeof value !== 'string') ||
    (parsed[1] !== 'upload-version' && parsed[1] !== 'artifact-version')
  ) {
    throw new Error('Invalid Notebook input preview key.')
  }
  return {
    projectId: parsed[0] as string,
    sourceKind: parsed[1],
    sourceFileId: parsed[2] as string,
    inputFileVersionId: parsed[3] as string
  }
}

// Observation reports unclassified changes under data/ and handoff/, not scientific file roles.
// Historical JSON is read permissively; this contract describes current runtime output.
export type NotebookWorkingFileKind = 'other'

// Keeps raw streams separate while also preserving a display-ready plain text projection.
export type NotebookTextOutput = {
  stdout: string
  stderr: string
  traceback: string
  plain: string[]
}

// Represents structured execution output returned by the interpreter bridge.
export type NotebookOutput =
  | {
      type: 'stream'
      name: 'stdout' | 'stderr'
      text: string
    }
  | {
      type: 'error'
      name?: string
      message?: string
      traceback: string
      // 1-based source line of the failing statement, when the kernel can attribute one (R).
      line?: number
    }
  | {
      type: 'text'
      text: string
    }
  | {
      type: 'json'
      data: unknown
    }
  | {
      // A mime→payload bundle for rich results (e.g. plots, scalar values). Text mimes are verbatim;
      // image/png is base64.
      type: 'display'
      data: Record<string, string>
      /** Read projection only. Stored records retain the captured MIME bundle. */
      deferredImageTypes?: string[]
    }

export type NotebookWorkingFile = {
  path: string
  relativePath: string
  kind: NotebookWorkingFileKind
  size?: number
  mtimeMs?: number
  createdByRunId?: string
  // Optional immutable generation evidence. Historical working-file entries predate this capture.
  generationId?: string
  checksum?: string
  change?: 'created' | 'modified'
}

// Captures the interpreter metadata persisted alongside run history.
// 'idle' is the resting state between runs; 'running' is written around a live cell/control run;
// 'restarting' covers the window of a restart() in progress; 'terminated' marks a proc dropped for
// being idle or lost to a crash/hard-timeout (see NotebookKernelExecutor). 'shutdown' remains the
// explicit user/app-initiated teardown. 'starting' and 'error' are reserved: proc spawn is transient
// and internal to the executor, and a kernel-level failure currently surfaces as a run-level 'failed'
// status rather than a distinct kernel state.
export type NotebookKernelMetadata = {
  pythonPath?: string
  kernelName: string
  runtimeRoot: string
  lastKnownStatus:
    'idle' | 'starting' | 'running' | 'error' | 'shutdown' | 'restarting' | 'terminated'
  // Exact persistent kernel instances known to have terminated while the app was alive. Optional
  // keeps existing run.json documents readable; an old coarse `terminated` without this field has
  // unknown ownership and is cleared only by an explicit restart.
  terminatedKernelInstances?: NotebookKernelInstanceIdentity[]
}

// Durable identity of one persistent notebook kernel. This deliberately stores domain fields rather
// than the executor's `${kind}:${environment}` routing string or an unstable operating-system PID.
export type NotebookKernelInstanceIdentity =
  { kind: 'python' | 'r'; environment: string } | { kind: 'repl' }

// Immutable source evidence for one registered helper generation loaded into a Python kernel.
// The host computes sourceDigest from the exact UTF-8 source stored here; callers never supply it.
export type NotebookHelperModuleEvidence = {
  helperId: string
  skillIdentity: string
  packageOrigin: string
  interfaceRevision: string
  registeredGeneration: string
  exports: string[]
  dependencies?: string[]
  source: string
  sourceDigest: string
}

export type NotebookHelperEvidenceStatus =
  | { state: 'complete' }
  | {
      state: 'incomplete'
      reasons: Array<'source-missing' | 'source-corrupt' | 'payload-limit'>
    }

// Stores one durable notebook execution, including code, output, and generated-file references.
export type ShellCommandState = 'not-submitted' | 'receipt-missing' | 'receipt-complete'

export type NotebookRunRecord = {
  runId: string
  executionMode?: 'foreground' | 'background'
  // Stable, lane-scoped identity for durable admission. Reusing it with the same fingerprint
  // returns this canonical Run; reusing it for different submitted work is a conflict. Optional
  // keeps historical run.json documents readable.
  submissionIdentity?: string
  submissionFingerprint?: string
  admittedAt?: number
  // Orthogonal durable intent. The primary status remains queued/running until the executor wins
  // the cancellation race and commits a confirmed terminal outcome.
  cancellationRequestedAt?: number
  cancellationReason?: string
  frozenRuntimeTarget?: {
    language: NotebookPersistentKernelKind
    environment: string
    processKey: string
    runtimeId?: string
    source?: 'managed' | 'external'
    interpreterPath?: string
    command?: string
    args?: string[]
    condaPrefix?: string
  }
  frozenPermissionScope?: {
    allowedHelperSkillIds: string[]
  }
  // Exact shell launch context captured before durable admission. Optional keeps legacy
  // records readable; new bash Runs never re-read mutable Session paths or host environment at
  // dispatch time.
  frozenShellContext?: {
    cwd: string
    handoffDir: string
    runtimeRoot: string
    notebookSessionRoot: string
    inputRoot: string
    protectedDirs: string[]
    environment: Record<string, string>
    timeoutMs: number
    platform: NodeJS.Platform
  }
  shellConcurrency?: {
    limit: number
    slot?: number
  }
  // App-owned one-shot identity joining an authorized ACP tool call to the execution admitted by
  // the authenticated Notebook RPC bridge. Optional keeps existing run.json documents readable.
  executionInvocationId?: string
  // Identifies one live persistent-kernel generation. A new value is allocated after process/app
  // restart; optional keeps legacy run.json documents readable without a migration.
  kernelEpochId?: string
  // New REPL cells publish initialized declarations. Absence preserves historical IIFE-local
  // semantics when rebuilding provenance; this never stores or restores live variable values.
  replPersistentBindings?: true
  // Whether this run's source was handed to the persistent data kernel. Pre-dispatch failures set
  // false so dependency projection never invents mutations; absent legacy evidence stays conservative.
  kernelDispatched?: boolean
  // False proves no user source began execution; absent evidence remains conservative.
  executionStarted?: boolean
  // Distinct connector catalog IDs resolved by the host during this REPL Run, including failures.
  // Keep arguments, tool results and errors out of this resource evidence.
  connectorAttempts?: readonly string[]
  // Sticky for the kernel epoch: every later Python run retains the complete loaded-helper set,
  // even when that cell omitted helperModules.
  helperModules?: NotebookHelperModuleEvidence[]
  helperEvidenceStatus?: NotebookHelperEvidenceStatus
  // Stable identity of the external runtime used by this run. Managed runs are reproducible from
  // their environment; external runs need this identity to rebuild a missing derived sidecar.
  runtimeId?: string
  // Exact shell capability captured before a shell Run. Optional keeps legacy run.json
  // documents readable without inventing a backend that was never recorded.
  shellRuntime?: ShellRuntimeBinding
  // Host classification for display-only diagnostics. Never infer grant authority from its absence.
  managedFolderAccess?: true
  // Host-owned folder recovery outcome. This is trusted metadata and must not be inferred from
  // command output, which a shell can spoof.
  folderAccessResolution?: 'approved' | 'denied' | 'review-required'
  cellId: string
  source: NotebookRunSource
  inputKind?: NotebookRunInputKind
  // The kernel that produced this run; python/r are analysis cells, repl/bash are
  // control-plane/shell.
  kernelKind: NotebookKernelKind
  script: string
  status: NotebookRunStatus
  startedAt: number
  endedAt?: number
  cwdBefore?: string
  cwdAfter?: string
  executionCount?: number
  text: NotebookTextOutput
  outputs: NotebookOutput[]
  // Retained only for reading/exporting historical run.json documents. New native Artifact
  // relationships are recorded by ArtifactVersion provenance and omit this field.
  artifacts?: ArtifactFile[]
  workingFiles: NotebookWorkingFile[]
  // Immutable file-generation evidence is stored in a checksummed per-run sidecar. Optional keeps
  // historical run.json documents readable without fabricating capture coverage.
  fileEvidence?: ExecutionFileEvidenceSummary
  // New native runs persist the exact registered input Versions. Optional keeps legacy run.json
  // documents readable; repository normalization supplies an empty array for old records.
  inputFiles?: NotebookRunInputFile[]
  truncated?: boolean
  // Exact shell outcome. Optional keeps non-shell and historical records compatible.
  exitCode?: number | null
  // Evidence captured at settlement, independent of the interpreter's subsequent availability.
  shellCommandState?: ShellCommandState
  shellCleanupFailure?: import('./notebook-execution-error').NotebookStopStage
  shellRuntimeStatus?: 'unavailable'
  recovery?: import('./execution-recovery').NotebookExecutionRecovery
  shellErrorCode?:
    'shell-runtime-unavailable' | 'shell-cleanup-incomplete' | 'shell-network-transport-unsupported'
  // Named env that produced this run (python/r only; omitted for repl/bash).
  environment?: string
  // Immutable completed-run environment evidence. The cache that helped build it is never referenced.
  environmentCapture?: NotebookRunEnvironmentCapture
  environmentManifest?: NotebookEnvironmentManifest
  environmentManifestChecksum?: string
  // Immutable package lock used to reconstruct this run's managed environment. Optional keeps
  // historical run.json documents readable without fabricating restore coverage.
  environmentLock?: NotebookRunEnvironmentLockCapture
  // Trusted turn/Branch attribution injected by the main-process RPC bridge. Legacy and user-run
  // records may omit it. An Artifact producer must share root/agent identity, belong to the trusted
  // Branch and message ancestry, and match the active Runtime Segment for the active prompt.
  rootFrameId?: string
  agentFrameId?: string
  messageBranchId?: string
  runtimeSegmentId?: string
  promptMessageId?: string
  // Why a run ended non-normally. 'app-terminated' is startup reconciliation after process death;
  // 'execution-error' is an unexpected execution-infrastructure rejection in the live process.
  // Optional keeps existing run.json documents readable without a migration.
  interruptionReason?: 'app-terminated' | 'execution-error'
}

// Main Agent history can contain both provisional and canonical root IDs. Resolve membership
// from existing provenance without rewriting the records; Subagents remain exact Frame matches.
export const createNotebookFrameRunFilter = (
  sessionId: string,
  agentFrameId: string,
  runs: readonly NotebookRunRecord[]
): ((run: NotebookRunRecord) => boolean) => {
  const canonicalRootFrameId = `root-frame-${sessionId}`
  const isRoot =
    agentFrameId === canonicalRootFrameId || runs.some((run) => run.rootFrameId === agentFrameId)
  return (run) =>
    run.agentFrameId === agentFrameId ||
    (isRoot &&
      run.agentFrameId !== undefined &&
      (run.agentFrameId === canonicalRootFrameId || run.agentFrameId === run.rootFrameId))
}

// Orthogonal to NotebookRunStatus: a completed run may later become stale when a name it depended
// on is redefined in the same persistent-kernel generation.
export type NotebookRunStaleness =
  | { state: 'clear' }
  | { state: 'stale'; causedByRunId: string; names: string[]; path: string[] }
  | { state: 'unknown'; reasons: string[] }

type NotebookAffectedRun = {
  runId: string
  cellId: string
  names: string[]
}

export type NotebookInvalidatedRun =
  | (NotebookAffectedRun & { state: 'stale' })
  | (NotebookAffectedRun & { state: 'unknown'; reasons: string[] })

// The complete JSON document persisted at each notebook session's run.json path.
export type NotebookRunDocument = ProjectIdScope & {
  version: 1
  sessionId: string
  artifactSessionId?: string
  workspaceCwd: string
  notebookSessionRoot: string
  dataRoot: string
  kernel: NotebookKernelMetadata
  runs: NotebookRunRecord[]
  updatedAt: number
  // v4 persisted per-language session runtime bindings (wire shape), so a session's bound runtime — and
  // why it may be unavailable — survives an app restart. Reloaded + revalidated on the next session
  // load (a bound runtime that is no longer enabled/detected becomes unavailable, never a silent
  // fallback). Absent for sessions that never bound a runtime.
  runtimeBindings?: NotebookRuntimeBindings
}

// Represents the editable in-memory cell state shown by the notebook preview.
export type NotebookCell = {
  id: string
  language: NotebookLanguage
  code: string
  status:
    | 'idle'
    | 'receiving-code'
    | 'running'
    | 'completed'
    | 'failed'
    | 'timeout'
    | 'interrupted'
    | 'cancelled'
  writeId?: string
  executionCount?: number
  latestRunId?: string
}

// Prevents the user terminal and the agent stream from editing the same cell concurrently.
export type NotebookWriteLock = {
  writeId: string
  cellId: string
  source: NotebookRunSource
  startedAt: number
}

// Live per-environment kernel status surfaced in state() for the multi-env preview (design D6). One
// entry per (kind, env) process the session has spawned, keyed by the executor's ProcessKey
// (`${kind}:${env}` for python/r, `repl` for the control kernel). The coarse `kernelStatus` on the
// session state stays the DEFAULT env's status for backward compat; this array is the per-env view.
// Live statuses remain in-memory; exact terminated instances are also restored from run.json so a
// relaunch can identify which environment needs recovery without persisting the full live-status map.
export type NotebookEnvironmentStatus = {
  folderAccess?: { roots: GrantedLocalRoot[]; restricted: boolean; kernelEpochId: string }
  processKey: string
  kind: 'python' | 'r' | 'repl'
  // Resolved env name for python/r; omitted for the env-agnostic repl kernel.
  environment?: string
  status: NotebookKernelMetadata['lastKnownStatus']
  // Set after an R install/uninstall: the live R session won't see the change until it restarts, so
  // the preview surfaces a restart prompt. Only R sets this (Python picks up new packages on import).
  restartRecommended?: boolean
}

// Lightweight, process-local projection for the Project Compute overview. Unlike state(), this
// describes only live execution resources and never materializes a dormant Notebook or reads Run
// history from disk.
export type NotebookProjectKernelActivity = ProjectIdScope & {
  sessionId: string
  processKey: string
  kind: 'python' | 'r' | 'repl'
  environment?: string
  status: Extract<
    NotebookKernelMetadata['lastKnownStatus'],
    'starting' | 'idle' | 'running' | 'restarting'
  >
  lastActivityAt: number
}

export type NotebookProjectBackgroundRunActivity = ProjectIdScope & {
  sessionId: string
  runId: string
  executionType: 'python' | 'r' | 'repl' | 'shell'
  processKey?: string
  title: string
  acceptedAt: number
}

// Display fields for the Session background-task list. Large code and output stay in Notebook.
export type NotebookBackgroundTask = Pick<
  NotebookRunRecord,
  | 'runId'
  | 'agentFrameId'
  | 'status'
  | 'kernelKind'
  | 'environment'
  | 'startedAt'
  | 'endedAt'
  | 'cancellationRequestedAt'
  | 'shellConcurrency'
> & { title: string }

export type NotebookBackgroundTaskSnapshot = { runs: NotebookBackgroundTask[] }

export type NotebookProjectActivityRequest = ProjectIdScope

export type NotebookProjectActivity = Readonly<{
  kernels: readonly NotebookProjectKernelActivity[]
  backgroundRuns: readonly NotebookProjectBackgroundRunActivity[]
  executionRefusals?: readonly NotebookExecutionRefusal[]
}>

// Bounded, non-persisted discovery metadata for one Agent's complete durable history. The renderer
// requests one summary at a time so old kernel kinds remain exportable without widening `runs`.
export type NotebookRunHistorySummary = {
  agentFrameId: string
  runCount: number
  kernelCounts: Record<NotebookKernelKind, number>
  latestDataKernel?: 'python' | 'r'
}

// Read-time discovery only: no code/output payloads, transcript reads, or persisted fields.
export type NotebookHistoryView = {
  kernelKind: NotebookKernelKind
  environment?: string
  runCount: number
  latestRunId: string
}

export type NotebookAgentSummary = {
  agentFrameId: string
  isRoot: boolean
  runCount: number
  // Newest view first, so an unopened view defaults to its actual last-used environment.
  views: NotebookHistoryView[]
}

export const summarizeNotebookHistory = (
  sessionId: string,
  runs: readonly NotebookRunRecord[]
): NotebookAgentSummary[] => {
  const canonicalRoot = `root-frame-${sessionId}`
  const agents = new Map<
    string,
    {
      first: NotebookRunRecord
      count: number
      views: Map<string, { run: NotebookRunRecord; count: number }>
    }
  >()
  const compare = (a: NotebookRunRecord, b: NotebookRunRecord): number =>
    a.startedAt - b.startedAt || a.runId.localeCompare(b.runId)
  const environmentOf = (run: NotebookRunRecord): string | undefined =>
    run.kernelKind === 'python' || run.kernelKind === 'r'
      ? (run.environment ?? (run.kernelKind === 'r' ? 'default-r' : 'default-python'))
      : undefined
  for (const run of runs) {
    if (!run.agentFrameId) continue
    const id = run.agentFrameId === run.rootFrameId ? canonicalRoot : run.agentFrameId
    const agent = agents.get(id) ?? { first: run, count: 0, views: new Map() }
    if (compare(run, agent.first) < 0) agent.first = run
    agent.count += 1
    const key = JSON.stringify([run.kernelKind, environmentOf(run)])
    const view = agent.views.get(key)
    agent.views.set(key, {
      run: view && compare(view.run, run) > 0 ? view.run : run,
      count: (view?.count ?? 0) + 1
    })
    agents.set(id, agent)
  }
  // First execution order gives delegates deterministic numbers independent of the current page.
  return [...agents.entries()]
    .sort((a, b) => compare(a[1].first, b[1].first) || a[0].localeCompare(b[0]))
    .map(([agentFrameId, agent]) => ({
      agentFrameId,
      isRoot: agentFrameId === canonicalRoot,
      runCount: agent.count,
      views: [...agent.views.values()]
        .sort((a, b) => compare(b.run, a.run))
        .map(({ run, count }) => ({
          kernelKind: run.kernelKind,
          ...(environmentOf(run) ? { environment: environmentOf(run) } : {}),
          runCount: count,
          latestRunId: run.runId
        }))
    }))
}

// Stable chronological cursor for renderer history pagination. runId disambiguates runs that share
// the same millisecond timestamp across Notebook lanes.
export type NotebookRunCursor = {
  startedAt: number
  runId: string
}

export type NotebookRunPage = {
  hasEarlierRuns: boolean
  oldestCursor?: NotebookRunCursor
}

// Renderer-facing snapshot of one shared notebook interpreter session.
export type NotebookSessionState = {
  id: string
  sessionId: string
  artifactSessionId?: string
  cwd: string
  notebookSessionRoot: string
  dataRoot: string
  runtimeRoot: string
  pythonPath?: string
  kernelStatus: NotebookKernelMetadata['lastKnownStatus']
  runJsonPath: string
  cells: NotebookCell[]
  activeWrite?: NotebookWriteLock
  activeRunId?: string
  // Total durable run count across lanes. `runs` is a bounded recent window for renderer safety.
  runCount: number
  // Latest durable environment evidence per data kernel, independent of the bounded run window.
  latestRunEnvironments: Partial<Record<'python' | 'r', string>>
  // Live execution target derived from each language's Session runtime binding. This is not
  // persisted; optional keeps older renderer/remote clients compatible.
  executionEnvironments?: Partial<Record<'python' | 'r', string>>
  // Current per-language runtime bindings returned by state(); optional keeps older renderer and
  // remote clients compatible. The binding itself is already persisted on NotebookRunDocument.
  runtimeBindings?: NotebookRuntimeBindings
  // Present only when state() requested one Agent's complete-history discovery metadata.
  historySummary?: NotebookRunHistorySummary
  // Complete Agent/kernel/environment discovery, independent of the bounded record window.
  agentSummaries: NotebookAgentSummary[]
  // Present on normal and cursor-paged renderer reads; omitted for sparse run-id/summary requests.
  historyPage?: NotebookRunPage
  runs: NotebookRunRecord[]
  recentRuns: NotebookRunRecord[]
  // Derived from run history and the rebuildable dependency-analysis sidecar; never written into
  // run.json. Optional keeps older renderer/remote clients compatible.
  runStaleness?: Record<string, NotebookRunStaleness>
  // Live per-(kind, env) kernel status view (design D6); empty until the session spawns a kernel.
  environments: NotebookEnvironmentStatus[]
}

// Lightweight session handle used by events and preview tabs to reopen the notebook.
export type NotebookSessionReference = ProjectIdScope & {
  sessionId: string
  workspaceCwd: string
  notebookSessionRoot: string
  dataRoot: string
  runtimeRoot: string
  runJsonPath: string
}

export type NotebookAvailableEvent = NotebookSessionReference
export type NotebookChangedEvent = NotebookSessionReference & {
  // A successful append changes only the draft cell code within an existing write lock.
  codeAppendOnly?: true
  // A draft acquired or released its write lock without changing Run history.
  codeWriteOnly?: true
}

// Extends a run record with workspace roots so the agent can decide what to do next.
export type NotebookRunSummary = Omit<
  NotebookRunRecord,
  | 'inputFiles'
  | 'submissionIdentity'
  | 'submissionFingerprint'
  | 'admittedAt'
  | 'frozenRuntimeTarget'
  | 'frozenPermissionScope'
> & {
  inputFiles: NotebookInputFileSummary[]
  notebookSessionRoot: string
  dataRoot: string
  runtimeRoot: string
  pythonPath?: string
  kernelName: string
  staleness?: NotebookRunStaleness
  invalidatedRuns?: NotebookInvalidatedRun[]
}

// Common routing fields required by every notebook command.
export type NotebookSessionRequest = OptionalProjectIdScope & {
  // Main-owned root execution captured at RPC admission; public adapters strip it.
  rootExecutionId?: string
  sessionId: string
  // External Task callers bind execution and later lookup to the active message branch. The
  // backend verifies this value against the Session graph; it is never treated as trusted frame
  // provenance.
  branchId?: string
  workspaceCwd: string
  provenanceContext?: NotebookRunProvenanceContext
  // Injected only by the authenticated local RPC bridge. Public/renderer adapters strip it.
  executionInvocationId?: string
  // Injected only by the authenticated local RPC bridge after resolving the active turn registry.
  // Renderer IPC strips this field before calling the runtime service.
  registeredInputFiles?: NotebookRunInputFile[]
  // Trusted prior uploads for file observation; recorded only if a read is confirmed.
  historicalInputCandidates?: NotebookRunInputFile[]
  // Injected only by the authenticated local RPC bridge for a Specialist-bound session. Renderer
  // IPC strips this field together with executionInvocationId; it is never caller authority.
  registeredHelperSkillIds?: string[]
  // Identifies the exact active input lease for this execution. The bridge generates it and the
  // kernel returns it when resolving an immutable input so overlapping runs cannot claim access.
  inputRunLeaseId?: string
}

// Restarts either every kernel in the Session (target omitted, preserving the historical behavior)
// or one exact data-kernel target. Runtime boundaries reject half-specified targets.
export type NotebookRestartRequest =
  | (NotebookSessionRequest & {
      language: NotebookLanguage
      environment: string
      kernel?: never
      expectedKernelEpochId?: string
    })
  | (NotebookSessionRequest & {
      kernel: 'repl'
      language?: never
      environment?: never
      expectedKernelEpochId?: string
    })
  | (NotebookSessionRequest & {
      language?: never
      environment?: never
      kernel?: never
      expectedKernelEpochId?: never
    })

// A normal state read returns the latest renderer window. Transcript hydration may additionally
// request immutable historical Runs by id without changing or widening that default window.
export const NOTEBOOK_STATE_TARGET_RUN_LIMIT = 20
export const NOTEBOOK_STATE_HISTORY_FRAME_ID_LIMIT_BYTES = 1_024
export const NOTEBOOK_STATE_HISTORY_PAGE_LIMIT = 100
export const NOTEBOOK_STATE_HISTORY_CURSOR_RUN_ID_LIMIT = 1_024

export const isNotebookRunCursor = (value: unknown): value is NotebookRunCursor => {
  if (!value || typeof value !== 'object') return false
  const cursor = value as Partial<NotebookRunCursor>
  return (
    Number.isFinite(cursor.startedAt) &&
    typeof cursor.runId === 'string' &&
    cursor.runId.length > 0 &&
    cursor.runId.length <= NOTEBOOK_STATE_HISTORY_CURSOR_RUN_ID_LIMIT
  )
}

export type NotebookRunFigureRequest = NotebookSessionRequest & {
  runId: string
  outputIndex: number
  mimeType: string
}

export type NotebookRunEvidenceRequest = NotebookSessionRequest & { runId: string }

export type NotebookRunEvidenceSnapshot = Pick<
  NotebookRunRecord,
  | 'runId'
  | 'kernelEpochId'
  | 'environmentCapture'
  | 'environmentManifestChecksum'
  | 'environmentManifest'
  | 'helperEvidenceStatus'
>

export type NotebookSessionStateRequest = NotebookSessionRequest & {
  runIds?: string[]
  historySummaryFrameId?: string
  historyBefore?: NotebookRunCursor
  historyLimit?: number
  /** Prefer a smaller initial Run window when opening the Notebook preview. */
  previewHistory?: true
  /** Return captured image MIME types without transferring their payloads. */
  deferImages?: true
}

// Read-only, process-local view of the selected live data-kernel namespace. These values are never
// persisted: a kernel restart destroys both the interpreter objects and the snapshot identity.
export type NotebookNamespaceRequest = NotebookSessionRequest & {
  language: NotebookLanguage
  environment: string
  includePrivate?: boolean
}

export type NotebookNamespaceVariable = {
  name: string
  type: string
  sizeBytes?: number
  shape?: string
  preview: string
  previewTruncated?: boolean
  private?: boolean
}

export type NotebookNamespaceSnapshot =
  | {
      status: 'available'
      language: NotebookLanguage
      environment: string
      kernelEpochId: string
      variableCount: number
      variablesTruncated: boolean
      variables: NotebookNamespaceVariable[]
    }
  | {
      status: 'unavailable'
      reason: 'kernel-not-live' | 'kernel-restarted'
    }

// Resolves the data kernel ('python' or 'r') that owns a given tab. For python/r tabs the
// answer is the tab itself; for repl/bash tabs it is the most recent data kernel that was
// active when the control run executed. Returns undefined when no data run has ever occurred.
export const resolveDataKernelForTab = (
  runs: NotebookRunRecord[],
  tab: NotebookKernelKind
): 'python' | 'r' | undefined => {
  if (tab === 'python' || tab === 'r') return tab
  for (let i = runs.length - 1; i >= 0; i--) {
    const run = runs[i]
    if (run && (run.kernelKind === 'python' || run.kernelKind === 'r')) return run.kernelKind
  }
  return undefined
}

export type ExportNotebookResult =
  | { saved: false }
  | { saved: true; download?: false; filePath: string }
  | { saved: true; download: true; file: { name: string; data: string } }

// Targets the data kernel for an export. The renderer passes the active tab's kernel so the
// resulting .ipynb uses the matching kernelspec and never falls back to "dominant" — that earlier
// silent rule made mixed sessions misleadingly export the wrong notebook. `repl` and `bash` are
// control-plane runs with no standalone kernelspec; the service translates them to the kernel of the
// most recent data run, or rejects the call when no data run has ever occurred.
export type ExportNotebookKernelRequest = NotebookSessionRequest & {
  kernel: NotebookKernelKind
  browserDownload?: boolean
  // Undefined exports the All projection; null selects legacy Runs without Frame attribution.
  agentFrameFilter?: string | null
}

// "Download all" path: every data kernel that actually has runs gets its own .ipynb in a directory
// the user picks, with control-plane runs grouped under the data kernel that was active at the time.
export type ExportNotebookAllRequest = NotebookSessionRequest & {
  agentFrameFilter?: string | null
  browserDownload?: boolean
}

export type ExportNotebookAllResult =
  | { saved: false }
  | {
      saved: true
      download?: false
      directory: string
      files: Array<{ kernel: 'python' | 'r'; filePath: string }>
    }
  | {
      saved: true
      download: true
      files: Array<{ kernel: 'python' | 'r'; name: string; data: string }>
    }

// Starts a streamed code write into a notebook cell.
export type BeginNotebookCodeCellRequest = NotebookSessionRequest & {
  cellId?: string
  source?: NotebookRunSource
  language?: NotebookLanguage
  // Named env to bind this cell to; omitted -> the default env for language.
  environment?: string
}

// Appends raw code text to an active write lock.
export type AppendNotebookCodeCellRequest = NotebookSessionRequest & {
  writeId: string
  cellId: string
  delta: string
}

// Releases the write lock after the agent has finished streaming code.
export type FinishNotebookCodeCellRequest = NotebookSessionRequest & {
  writeId: string
  cellId: string
}

// Cancels exactly one active write and discards its unfinished code.
export type AbortNotebookCodeCellRequest = FinishNotebookCodeCellRequest

// Runs an existing cell in the shared interpreter.
export type RunNotebookCellRequest = NotebookSessionRequest & {
  cellId: string
  background?: boolean
  timeoutMs?: number
  source?: NotebookRunSource
  inputKind?: NotebookRunInputKind
  // Named env to run this cell in; omitted -> the default env for the cell's language.
  environment?: string
}

// Convenience request that writes a cell and runs it in one command.
export type ExecuteNotebookCodeRequest = NotebookSessionRequest & {
  code: string
  background?: boolean
  // Stable IDs resolved by the host-owned registered Skill catalog. Callers cannot provide helper
  // implementation paths, source, or digests.
  helperModules?: string[]
  // Immutable Artifact Versions produced or selected during the current control-plane workflow.
  // The main process resolves and validates these identities before dispatch, then records them as
  // inputs of this Run. This is intentionally identities-only: callers cannot supply paths or
  // provenance metadata.
  artifactVersionInputs?: string[]
  timeoutMs?: number
  cellId?: string
  source?: NotebookRunSource
  inputKind?: NotebookRunInputKind
  language?: NotebookLanguage
  // Named env to execute in; omitted -> the default env for language.
  environment?: string
}

// Runs code on the control-plane REPL kernel (JS; the only kernel with host.mcp connector access).
// Distinct from data cells: durable Run history uses kernelKind "repl", with no NotebookLanguage.
export type ExecuteNotebookControlRequest = NotebookSessionRequest & {
  code: string
  background?: boolean
  timeoutMs?: number
}

// Runs a command in the live session lane's shell. State lasts until the interpreter stops;
// each invocation is still persisted as a separate "bash" Run, without variable snapshots.
export type ExecuteShellRequest = NotebookSessionRequest & {
  command: string
  background?: boolean
  timeoutMs?: number
  // App-owned capability binding. MCP callers cannot choose this field; the stdio bridge injects
  // the immutable binding it advertised when the capability was created.
  shellRuntime?: ShellRuntimeBinding
}
