import type {
  NotebookEnvironmentStatus,
  NotebookShellCommandLanguage,
  RequestNotebookNetworkAccessResult,
  ShellRuntimeBinding
} from '../../shared/notebook'
import type { WindowsNotebookRuntime } from './windows-notebook-runtime'

export const NOTEBOOK_NETWORK_APPROVAL_RETRY_MESSAGE =
  'NETWORK_APPROVAL_RETRY_REQUIRED: Network access was approved, but the connection or execution has ended. Review possible side effects and retry the command explicitly. The command was not replayed.'

export type NotebookSandboxTarget =
  | Readonly<{ kind: 'native' }>
  | Readonly<{
      kind: 'wsl2'
      profileId: string
      distro: string
      user: string
    }>

export type NotebookSandboxCleanupReason = 'exit' | 'cancel' | 'timeout' | 'spawn-failed'

export { NotebookFolderPermissionsChangedError } from '../../shared/local-fs'

/**
 * Evidence about the child process owned by a sandbox request.
 *
 * `never-started` is stronger than a failed termination attempt: no child was
 * created, so releasing command resources cannot strand a process tree.
 * `termination-unknown` is deliberately conservative and keeps the owning
 * cleanup fence in place until the original owner supplies new proof.
 */
export type NotebookSandboxProcessState =
  'never-started' | 'started-and-reaped' | 'termination-unknown'

export type NotebookSandboxCleanupResult = Readonly<{
  processesTerminated: boolean
  processState?: NotebookSandboxProcessState
  networkClosed: boolean
  temporaryResourcesRemoved: boolean
  temporaryCleanupPath?: string
  temporaryCleanupId?: string
  /** The sandbox owner has durably taken over the remaining private file cleanup. */
  fileCleanupDetached?: true
  admission?: 'blocked' | 'independent-command-allowed'
}>

export type NotebookSandboxProcessOutcome = Readonly<{
  processesTerminated: boolean
  /** Explicit child lifecycle evidence. Omitted by older callers and inferred from the boolean. */
  processState?: NotebookSandboxProcessState
  /** Retained by the command owner; rechecks the same owned tree, never a replacement PID. */
  confirmTermination?: () => Promise<boolean>
  /** Retires the proven Shell tree's ownership receipt when the file owner takes over. */
  releaseShellProcessOwnership?: () => void
}>

/** Attach lifecycle evidence while retaining the legacy termination projection. */
export const withNotebookSandboxProcessState = (
  outcome: Omit<NotebookSandboxProcessOutcome, 'processState'>,
  processState: NotebookSandboxProcessState
): NotebookSandboxProcessOutcome => {
  return { ...outcome, processState, processesTerminated: processState !== 'termination-unknown' }
}

export type NotebookSandboxInvocation = Readonly<{
  target?: NotebookSandboxTarget
  executable: string
  args: readonly string[]
  electronAsNode?: boolean
  env: NodeJS.ProcessEnv
  pathEnvironment?: NodeJS.ProcessEnv
  cwd: string
  commandText: string
  executionReference?: string
  sessionId: string
  projectId: string
  runtime: 'python' | 'r' | 'repl' | 'bash'
  /** Original owner keeps persistent process cleanup and verification after launch. */
  kernelEpochId?: string
  /** Exact public hostnames granted only to this wrapped process. */
  allowedNetworkHosts?: readonly string[]
  localRpcSocketPath?: string
  inheritedFileDescriptorCount?: number
  // Package installers opt in so standard Windows mode can contain helpers in a native Job Object.
  superviseProcessTree?: boolean
  /** Native Windows host forwards its stdin into this private Shell control pipe. */
  windowsShellControlPipe?: string
  /** Selected Windows protection mode, retained through launch; omitted callers use the owner's mode. */
  windowsProtectionRequired?: boolean
  /** A durable grant used for admission must still be authorized at launch. */
  windowsRuntimeAccessRequired?: boolean
  filesystem: Readonly<{
    readOnlyRoots: readonly string[]
    optionalReadOnlyRoots?: readonly string[]
    optionalReadWriteRoots?: readonly string[]
    readWriteRoots: readonly string[]
    deniedReadRoots: readonly string[]
    deniedWriteRoots: readonly string[]
  }>
  signal?: AbortSignal
}>

export type NotebookFolderWriter = { sessionId: string; paths: string[] }
export type PriorNotebookFolderWriter = NotebookFolderWriter & {
  unknown?: boolean
  receiptId: string
  proofToken?: string
}

export type NotebookSandboxedSpawn = Readonly<{
  folderWrites?: NotebookFolderWriter
  memoryProbe?: import('@aipoch/notebook-network-sandbox').NotebookSandboxedProcess['memoryProbe']
  executable: string
  args: readonly string[]
  env: NodeJS.ProcessEnv
  /** Durable proof files for a Windows supervisor Job Object, when one owns this process tree. */
  processTreeProof?: Readonly<{
    path: string
    token: string
    requestPath: string
  }>
  // Validates launch-bound evidence that no workload remains: never started or Job Object empty.
  confirmProcessTreeTermination?: () => Promise<boolean>
  requestProcessTreeTermination?: () => Promise<boolean>
  confirmProcessState?: () => Promise<NotebookSandboxProcessState>
  beginSpawn?: () => Readonly<{ started: () => void; notStarted: () => void }>
  /** A persistent Shell must check its actual launch grants before accepting another command. */
  folderPermissionsCurrent?: () => boolean
  beginExecution?: (request?: {
    commandText: string
    executionReference?: string
    signal?: AbortSignal
    onNetworkWaitChange?: (waiting: boolean) => void
  }) => () => void
  waitForNetworkApprovals?: () => Promise<void>
  networkApprovalRetryRequired?: () => boolean
  onNetworkWaitChange?: (listener: (waiting: boolean) => void) => () => void
  annotateStderr: (stderr: string, stdout?: string) => string
  cleanup: (
    reason: NotebookSandboxCleanupReason,
    processOutcome: NotebookSandboxProcessOutcome
  ) => Promise<NotebookSandboxCleanupResult>
}>

export type NotebookNetworkAccessDecisionRequest = Readonly<{
  recordId?: string
  sessionId: string
  projectId: string
  hostname: string
  port?: number
  protocol?: 'http' | 'https'
  reason: string
  runtime?: NotebookSandboxInvocation['runtime']
  command?: string
  signal?: AbortSignal
}>

export type NotebookNetworkAccessDecisionResult = RequestNotebookNetworkAccessResult

// The native UAC decision cancels preparation before any cell is dispatched.
export class NotebookRuntimeAccessCancelledError extends Error {
  constructor(
    message = 'R access authorization was cancelled. Automatic retries in this conversation will not prompt again. Use Authorize and verify in Runtimes to retry authorization.'
  ) {
    super(message)
    this.name = 'NotebookRuntimeAccessCancelledError'
  }
}

export type NotebookRuntimeAccessAdmission = Readonly<{
  windowsProtectionRequired: boolean
  windowsRuntimeAccessRequired: boolean
}>

export interface NotebookProcessSandbox {
  trackPriorFolderWriters?(writers: PriorNotebookFolderWriter[]): void
  recoverFolderWrites?(writers: PriorNotebookFolderWriter[]): Promise<void>
  folderAccessForKernel?(epoch: string): NotebookEnvironmentStatus['folderAccess']
  retryConfirmedShellFileCleanup?(request: {
    id: string
    projectId: string
    sessionId: string
  }): Promise<boolean>
  resolveWindowsRuntime?(request: {
    runtime: 'repl' | 'bash'
    binding?: ShellRuntimeBinding
    signal?: AbortSignal
  }): Promise<WindowsNotebookRuntime | null | undefined>
  ensureRuntimeAccess?(
    request: Pick<NotebookSandboxInvocation, 'runtime' | 'executable' | 'sessionId' | 'signal'>
  ): Promise<NotebookRuntimeAccessAdmission | void>
  wrap(invocation: NotebookSandboxInvocation): Promise<NotebookSandboxedSpawn>
  requestNetworkAccess?(
    request: NotebookNetworkAccessDecisionRequest
  ): Promise<NotebookNetworkAccessDecisionResult>
}

// Host-owned recovery: the pending tool call remains parked until a human decides.
export type NotebookFolderAccessDecision = 'approved' | 'denied' | 'review-required' | 'ineligible'

export type NotebookFolderAccessRequest = Readonly<{
  projectId: string
  sessionId: string
  runId: string
  command: string
  path: string
  diagnostics: string
  language?: NotebookShellCommandLanguage
  onPrompted?: () => void
  signal: AbortSignal
}>
