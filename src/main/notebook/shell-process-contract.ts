import type { NotebookExecutionRecovery } from '../../shared/execution-recovery'
import type { NotebookStopFailure } from '../../shared/notebook-execution-error'
import type { GrantedLocalRoot } from '../../shared/local-fs'
import type {
  NotebookRunStatus,
  ShellCommandState,
  ShellRuntimeBinding
} from '../../shared/notebook'

export type NotebookShellResult = {
  runId?: string
  kernelDispatched?: boolean
  executionStarted?: boolean
  stdout: string
  stderr: string
  exitCode: number | null
  // Foreground results project the durable Run outcome.
  status?: NotebookRunStatus
  shellCommandState?: ShellCommandState
  // Persistable cleanup stage. Live stop targets and paths stay with the process owner.
  shellCleanupFailure?: NotebookStopFailure['stage']
  cwd?: string
  cwdBefore?: string
  truncated?: boolean
  cancelled?: boolean
  // Private evidence from the command deadline and process owner.
  timedOut?: true
  ownedTreeReaped?: boolean
  /** Set only when the command was never delivered and the old sandbox was cleaned. */
  retryWithCurrentGrants?: true
  stopFailure?: NotebookStopFailure
  stopIdentity?: object
  temporaryCleanupId?: string
  fileCleanupDetached?: true
  runtimeStatus?: 'unavailable'
  recovery?: NotebookExecutionRecovery
  errorCode?:
    'shell-runtime-unavailable' | 'shell-cleanup-incomplete' | 'shell-network-transport-unsupported'
}

export const hasIncompleteShellCleanup = (result: NotebookShellResult | undefined): boolean =>
  result?.ownedTreeReaped === false || result?.errorCode === 'shell-cleanup-incomplete'

export type NotebookShellDispatchBinding = {
  isCurrent(): boolean
  release(): void
}

export const retiredShellDispatchResult = (): NotebookShellResult => ({
  stdout: '',
  stderr: 'Shell command was cancelled.',
  exitCode: null,
  cancelled: true,
  shellCommandState: 'not-submitted',
  executionStarted: false,
  kernelDispatched: false
})

export type NotebookShellProcessRequest = {
  resolveSessionEnv?: import('./session-environment').ResolveSessionEnvironment
  executionAdmission?: import('./execution-admission').NotebookExecutionAdmission
  laneKey?: string
  runId?: string
  command: string
  cwd: string
  handoffDir: string
  runtimeRoot: string
  notebookSessionRoot?: string
  inputRoot?: string
  protectedDirs?: readonly string[]
  environment?: NodeJS.ProcessEnv
  executionReference?: string
  sessionId: string
  projectId: string
  timeoutMs?: number
  signal?: AbortSignal
  runtimeBinding?: ShellRuntimeBinding
  grantedRoots?: readonly GrantedLocalRoot[]
}
