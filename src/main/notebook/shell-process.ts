import { maskSecretOutput, type SessionEnvironment } from './session-environment'
import { compilePowerShellCommand } from './powershell-native-capture'
import { releaseNotebookResources, type NotebookOwnedResource } from './owned-resources'
import { NotebookExecutionAdmissionError } from './execution-admission'
import { ExecutionDeadline } from './execution-deadline'
import { spawn, type ChildProcess, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { dirname } from 'node:path'
import { nodeRuntimeEnvironment } from '../node-process-host'
import { augmentedPathEnv } from '../settings/shell-path'
import {
  ShellCellSession,
  ShellCellTimeout,
  ShellCellTransportError,
  type WindowsShellProcessControl
} from './shell-cell-session'
import { createWslExecutionMemoryPolicy } from './memory-policy-wsl'
import type { IdleInterpreter } from './idle-reclamation'
import {
  retiredShellDispatchResult,
  type NotebookShellDispatchBinding,
  type NotebookShellProcessRequest,
  type NotebookShellResult
} from './shell-process-contract'
import type { ShellProcessLaunchOwnership } from './shell-process-ownership.windows-posix'

import {
  buildShellProcessEnvironment,
  environmentPathRoots,
  notebookWorkloadCacheEnv,
  notebookWorkloadCacheRoot,
  prepareNotebookWorkloadCache
} from '@aipoch/environment'
import type { ShellRuntimeBinding } from '../../shared/notebook'
import { NOTEBOOK_SHELL_DEFAULT_TIMEOUT_MS } from '../../shared/notebook'
import {
  ProcessTreeUnavailableError,
  assertProcessTreeSupport,
  capturePosixProcessTreeIdentity,
  createPosixProcessTreeOwnership,
  registerProcessTreeOwnership,
  terminateProcessTree,
  trackOwnedPosixProcessTree,
  type ProcessTreeKillResult
} from '../process-tree'
import {
  hasVerifiedWindowsProcessTreeMember,
  inspectWindowsChildJobProcessIds,
  reapWindowsOwnedJob,
  spawnWindowsOwnedProcess
} from '../process-tree-windows'
import { resolveWindowsPowerShellExecutable } from '../windows-powershell'
import { wsl2BashPreviewStatus } from '../wsl/wsl2-preview-gate'
import {
  NOTEBOOK_DIAGNOSTIC_RESERVE_BYTES,
  NOTEBOOK_TEXT_LIMIT_BYTES,
  limitUtf8
} from './content-limits'
import { detectManagedRuntimeMutation, protectManagedRuntimeWrites } from './managed-runtime-guard'
import {
  NOTEBOOK_NETWORK_APPROVAL_RETRY_MESSAGE,
  NotebookFolderPermissionsChangedError,
  withNotebookSandboxProcessState,
  type NotebookProcessSandbox,
  type NotebookSandboxCleanupReason,
  type NotebookSandboxCleanupResult,
  type NotebookSandboxProcessOutcome
} from './process-sandbox'
import {
  prepareShellNpmEnvironment,
  shellNpmPaths,
  shellNpmReadRoots
} from './shell-npm-environment'
import {
  captureShellRuntimeBinding,
  defaultShellRuntimeBinding,
  shellRuntimePlatform,
  shellRuntimeSandboxTarget
} from './shell-runtime'
import {
  resolveWindowsNotebookRuntime,
  resolveWindowsNotebookNodeRuntime,
  windowsNotebookNodeEnvironment,
  windowsNotebookRuntimeEnvironment
} from './windows-notebook-runtime'

const SHELL_TIMEOUT_MESSAGE_RESERVE_BYTES = 256
const SHELL_CLEANUP_INCOMPLETE_MESSAGE =
  'SHELL_CLEANUP_INCOMPLETE: Shell resource cleanup did not complete.'
const SHELL_NETWORK_TRANSPORT_UNSUPPORTED_PREFIX = 'WSL2_NETWORK_TRANSPORT_UNSUPPORTED:'

const shellStopFailureFor = (
  evidence: NotebookSandboxCleanupResult
): NonNullable<NotebookShellResult['stopFailure']> => ({
  stage: !evidence.processesTerminated ? 'process' : !evidence.networkClosed ? 'network' : 'files',
  ...(evidence.temporaryCleanupPath ? { path: evidence.temporaryCleanupPath } : {})
})

// Result of one bash_execute run. No status/traceback classification: the shell is
// expected to fail non-zero sometimes, so the caller inspects exitCode directly instead of a
// completed/failed status flag.

// Runtime-private port: platform invocation, encoding, env projection, and teardown stay in its adapter.
type NotebookShellProcess = {
  memoryPolicy?(
    executionScope: string
  ): import('./execution-admission').NotebookMemoryPolicyPort | undefined
  resources?: () => NotebookOwnedResource[]
  monitoredProcesses?: () => import('./process-monitor').MonitoredInterpreter[]
  idleProcesses?: () => Array<IdleInterpreter & { laneKey?: string }>
  execute(request: NotebookShellProcessRequest): Promise<NotebookShellResult>
  captureDispatch?(request: ShellDispatchScope): NotebookShellDispatchBinding | undefined
  prepareEnvironment?(
    request: Pick<
      NotebookShellProcessRequest,
      'handoffDir' | 'runtimeRoot' | 'runtimeBinding' | 'signal'
    >
  ): Promise<NodeJS.ProcessEnv>
  shutdown?(scope: {
    projectId?: string
    sessionId?: string
    laneKey?: string
  }): Promise<{ reaped: boolean }>
  prepare?(request: NotebookShellProcessRequest): Promise<{
    execute(signal?: AbortSignal): Promise<NotebookShellResult>
    dispose(): void
  }>
}

type ShellDispatchScope = Pick<
  NotebookShellProcessRequest,
  'projectId' | 'sessionId' | 'laneKey' | 'notebookSessionRoot' | 'runtimeBinding'
>

type PreparedShellLaunch = {
  platform: NodeJS.Platform
  invocation: ShellInvocation
  baseEnv: NodeJS.ProcessEnv
  sandboxed?: Awaited<ReturnType<NotebookProcessSandbox['wrap']>>
  endSandboxExecution?: () => void
  deferExecution?: boolean
}

const buildShellEnv = (
  handoffDir: string,
  platform: NodeJS.Platform = process.platform,
  sourceEnv: NodeJS.ProcessEnv = process.env,
  runtimeRoot?: string,
  workloadCacheEnv?: NodeJS.ProcessEnv,
  binding: ShellRuntimeBinding = defaultShellRuntimeBinding(platform),
  hostPlatform: NodeJS.Platform = platform
): NodeJS.ProcessEnv => {
  const env = buildShellProcessEnvironment(
    platform,
    platform === 'darwin' ? augmentedPathEnv(sourceEnv) : sourceEnv
  )
  // Handoff and PowerShell bootstrap variables are the Notebook host's protocol.
  env.OPEN_SCIENCE_HANDOFF_DIR = handoffDir
  if (platform === 'win32' && env.PSModulePath) env.OPEN_SCIENCE_PSMODULEPATH = env.PSModulePath
  if (runtimeRoot) {
    Object.assign(env, workloadCacheEnv ?? notebookWorkloadCacheEnv(runtimeRoot))
  }
  if (hostPlatform !== 'win32' || binding.kind !== 'powershell') return env
  return binding.version === '7.6'
    ? windowsNotebookRuntimeEnvironment(env, resolveWindowsNotebookRuntime())
    : windowsNotebookNodeEnvironment(env, resolveWindowsNotebookNodeRuntime())
}

const POWERSHELL_CLIXML_BLOCK = /#< CLIXML\r?\n<Objs\b[\s\S]*?<\/Objs>(?:\r?\n)?/gu

const isPowerShellProgressClixml = (block: string): boolean => {
  const xmlStart = block.indexOf('<Objs')
  if (xmlStart === -1) return false

  const xml = block.slice(xmlStart)
  const objectStreamPattern = /<Obj\b[^>]*\bS=(["'])(.*?)\1/giu
  let sawObject = false
  let match: RegExpExecArray | null

  while ((match = objectStreamPattern.exec(xml)) !== null) {
    sawObject = true
    if (match[2].toLowerCase() !== 'progress') return false
  }

  return sawObject
}

const skipOneLineBreak = (text: string, index: number): number => {
  if (text.startsWith('\r\n', index)) return index + 2
  if (text[index] === '\n' || text[index] === '\r') return index + 1
  return index
}

const normalizePowerShellStderr = (
  stderr: string,
  platform: NodeJS.Platform = process.platform
): string => {
  if (platform !== 'win32' || !stderr.includes('#< CLIXML')) return stderr

  let normalized = ''
  let cursor = 0
  let match: RegExpExecArray | null
  POWERSHELL_CLIXML_BLOCK.lastIndex = 0

  while ((match = POWERSHELL_CLIXML_BLOCK.exec(stderr)) !== null) {
    if (!isPowerShellProgressClixml(match[0])) continue

    normalized += stderr.slice(cursor, match.index)
    cursor = match.index + match[0].length
    if (normalized.endsWith('\n')) cursor = skipOneLineBreak(stderr, cursor)
  }

  if (cursor === 0) return stderr
  return normalized + stderr.slice(cursor)
}

type ShellInvocation = {
  executable: string
  args: string[]
}

// PowerShell receives a UTF-16LE wrapper around a separately encoded UTF-8 script block, isolating
// trailing syntax from UTF-8 setup and the $?/$LASTEXITCODE normalization.
const powerShellCommandArgs = (
  command: string,
  binding: Extract<ShellRuntimeBinding, { kind: 'powershell' }>
): string[] => {
  const encodedCommand = Buffer.from(command, 'utf8').toString('base64')
  const script = [
    'try {',
    'if ($Error.Count -gt 0) { throw $Error[0] }',
    'if ($env:OPEN_SCIENCE_PSMODULEPATH) {',
    '  $env:PSModulePath = $env:OPEN_SCIENCE_PSMODULEPATH',
    // Import the common in-box command modules by absolute path so their first use does not scan
    // the larger AllUsers tree. Keep AllUsers first in PSModulePath so updated or additional
    // machine modules retain Windows PowerShell's standard precedence for every other command.
    '  Import-Module "$PSHOME\\Modules\\Microsoft.PowerShell.Management\\Microsoft.PowerShell.Management.psd1" -ErrorAction Stop',
    '  Import-Module "$PSHOME\\Modules\\Microsoft.PowerShell.Utility\\Microsoft.PowerShell.Utility.psd1" -ErrorAction Stop',
    "  [System.Environment]::SetEnvironmentVariable('OPEN_SCIENCE_PSMODULEPATH', $null, [System.EnvironmentVariableTarget]::Process)",
    '}',
    '$openScienceUtf8 = [System.Text.UTF8Encoding]::new($false)',
    '[Console]::OutputEncoding = $openScienceUtf8',
    '$OutputEncoding = $openScienceUtf8',
    `$openScienceCommandBase64 = '${encodedCommand}'`,
    '$global:LASTEXITCODE = 0',
    "$ProgressPreference = 'SilentlyContinue'",
    "$ErrorActionPreference = 'Stop'",
    '$openScienceCommandText = [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($openScienceCommandBase64))',
    `$openScienceCommand = ${compilePowerShellCommand(command, '$openScienceCommandText', binding)}`,
    '& $openScienceCommand',
    '$openScienceSucceeded = $?',
    '$openScienceNativeExitCode = $LASTEXITCODE',
    'if ($openScienceNativeExitCode -is [int] -and $openScienceNativeExitCode -ne 0) { exit $openScienceNativeExitCode }',
    'if ($openScienceSucceeded) { exit 0 }',
    '} catch {',
    '[Console]::Error.WriteLine($_.ToString())',
    '}',
    'exit 1'
  ].join('\n')

  const encoded = Buffer.from(script, 'utf16le').toString('base64')
  // Use UTF-8 for a large 5.1 launch so adding the capture adapter does not consume the
  // Windows command-line budget of a previously valid cell. The argument contains only
  // a fixed decoder and Base64 data, independent of user quoting or trailing syntax.
  if (binding.version === '5.1' && command.includes('2>') && encoded.length >= 30_000) {
    const utf8 = Buffer.from(script, 'utf8').toString('base64')
    return [
      '-Command',
      `. ([ScriptBlock]::Create([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${utf8}'))))`
    ]
  }
  return ['-EncodedCommand', encoded]
}

// Resolve the command interpreter explicitly instead of using shell:true. Node's Windows default is
// cmd.exe, whose command language cannot run the POSIX-style commands agents commonly emit.
const resolveShellInvocation = (
  command: string,
  runtime: NodeJS.Platform | ShellRuntimeBinding = process.platform
): ShellInvocation => {
  const binding = typeof runtime === 'string' ? defaultShellRuntimeBinding(runtime) : runtime
  return binding.kind === 'powershell'
    ? {
        executable:
          binding.version === '7.6'
            ? resolveWindowsNotebookRuntime().powershell
            : resolveWindowsPowerShellExecutable(),
        args: [
          '-NoLogo',
          '-NoProfile',
          '-NonInteractive',
          ...powerShellCommandArgs(command, binding)
        ]
      }
    : {
        executable: binding.kind === 'wsl2-bash' ? '/bin/bash' : binding.shell,
        args: ['-c', command]
      }
}

const resolveShellProcessInvocation = (
  command: string,
  runtimeBinding: ShellRuntimeBinding,
  runtimeRoot: string,
  hostPlatform: NodeJS.Platform,
  hasProcessSandbox: boolean
): ShellInvocation => {
  const invocation = resolveShellInvocation(command, runtimeBinding)
  return hasProcessSandbox
    ? invocation
    : protectManagedRuntimeWrites(invocation, runtimeRoot, hostPlatform, [
        shellNpmPaths(runtimeRoot, shellRuntimePlatform(runtimeBinding, hostPlatform)).prefix
      ])
}

// Cancellation and timeout settle only after the bounded process-tree terminator finishes, so callers
// may safely tear down or remove the Session workspace after this promise resolves.
const terminateShellOnTimeout = async (
  child: ChildProcess,
  platform: NodeJS.Platform = process.platform,
  terminateTree: (process: ChildProcess) => Promise<ProcessTreeKillResult> = terminateProcessTree
): Promise<ProcessTreeKillResult> => {
  void platform
  try {
    return await terminateTree(child)
  } catch {
    // Preserve runShellCommand's never-reject contract even when the best-effort terminator fails.
    return { reaped: false }
  }
}

// Runs one fresh platform-native process with the Session cwd and handoff channel. Spawn failure,
// non-zero exit, and timeout all resolve as ordinary results instead of rejecting.
class ShellPreparationError extends Error {
  constructor(
    readonly result: NotebookShellResult,
    readonly retryCleanup?: () => Promise<boolean>
  ) {
    super(result.stderr)
  }
}

const prepareWindowsShellRuntime = async (
  platform: NodeJS.Platform,
  binding: ShellRuntimeBinding,
  processSandbox?: NotebookProcessSandbox,
  signal?: AbortSignal
): Promise<boolean | undefined> => {
  if (platform !== 'win32' || binding.kind !== 'powershell') return undefined
  try {
    const runtime = await processSandbox?.resolveWindowsRuntime?.({
      runtime: 'bash',
      binding,
      signal
    })
    return runtime === undefined ? undefined : runtime !== null
  } catch (error) {
    throw new ShellPreparationError({
      stdout: '',
      stderr: error instanceof Error ? error.message : String(error),
      exitCode: null,
      runtimeStatus: 'unavailable',
      errorCode: 'shell-runtime-unavailable',
      recovery: { execution: 'not-started', retryAfter: 'runtime-ready' }
    })
  }
}

const prepareShellLaunch = async (
  options: NotebookShellProcessRequest & {
    previewAvailable?: () => boolean
    launchCommand?: string
    windowsShellControlPipe?: string
    deferExecution?: boolean
  },
  platform: NodeJS.Platform = process.platform,
  processSandbox?: NotebookProcessSandbox
): Promise<PreparedShellLaunch> => {
  return prepareShellLaunchOptions({ ...options, platform, processSandbox })
}

const prepareShellLaunchOptions = async (
  options: NotebookShellProcessRequest & {
    platform?: NodeJS.Platform
    processSandbox?: NotebookProcessSandbox
    previewAvailable?: () => boolean
    launchCommand?: string
    windowsShellControlPipe?: string
    deferExecution?: boolean
  }
): Promise<PreparedShellLaunch> => {
  const hostPlatform = options.platform ?? process.platform
  try {
    assertProcessTreeSupport(hostPlatform)
  } catch (error) {
    throw new ShellPreparationError({
      stdout: '',
      stderr: error instanceof Error ? error.message : String(error),
      exitCode: null,
      runtimeStatus: 'unavailable',
      errorCode: 'shell-runtime-unavailable',
      recovery: { execution: 'not-started', retryAfter: 'runtime-ready' }
    })
  }
  const runtimeBinding = options.runtimeBinding ?? defaultShellRuntimeBinding(hostPlatform)
  const windowsProtectionRequired = await prepareWindowsShellRuntime(
    hostPlatform,
    runtimeBinding,
    options.processSandbox,
    options.signal
  )
  if (
    runtimeBinding.kind === 'wsl2-bash' &&
    (!(options.previewAvailable ?? (() => wsl2BashPreviewStatus().available))() ||
      !options.processSandbox)
  ) {
    throw new ShellPreparationError({
      stdout: '',
      stderr: 'SHELL_RUNTIME_UNAVAILABLE: The selected WSL2 Bash runtime is unavailable.',
      exitCode: null,
      runtimeStatus: 'unavailable',
      errorCode: 'shell-runtime-unavailable',
      recovery: { execution: 'not-started', retryAfter: 'runtime-ready' }
    })
  }
  const runtimePlatform = shellRuntimePlatform(runtimeBinding, hostPlatform)

  let shellEnv: NodeJS.ProcessEnv
  let workloadCacheEnv: NodeJS.ProcessEnv
  let npmReadRoots: string[] = []
  try {
    workloadCacheEnv = prepareNotebookWorkloadCache(options.runtimeRoot)
    shellEnv = options.environment
      ? { ...options.environment }
      : buildShellEnv(
          options.handoffDir,
          runtimePlatform,
          process.env,
          options.runtimeRoot,
          workloadCacheEnv,
          runtimeBinding,
          hostPlatform
        )
    if (options.environment && hostPlatform === 'win32' && runtimeBinding.kind === 'powershell') {
      shellEnv =
        runtimeBinding.version === '7.6'
          ? windowsNotebookRuntimeEnvironment(shellEnv, resolveWindowsNotebookRuntime())
          : windowsNotebookNodeEnvironment(shellEnv, resolveWindowsNotebookNodeRuntime())
    }
    // Resolve host npm before injecting the workload-writable global bin into PATH.
    if (options.processSandbox && runtimeBinding.kind === 'native-posix') {
      npmReadRoots = shellNpmReadRoots(shellEnv, runtimePlatform)
    }
    shellEnv = prepareShellNpmEnvironment(options.runtimeRoot, runtimePlatform, shellEnv)
    if (hostPlatform === 'win32' && runtimeBinding.kind === 'powershell') {
      shellEnv =
        runtimeBinding.version === '7.6'
          ? windowsNotebookRuntimeEnvironment(shellEnv, resolveWindowsNotebookRuntime())
          : windowsNotebookNodeEnvironment(shellEnv, resolveWindowsNotebookNodeRuntime())
    }
    if (options.inputRoot) shellEnv.OPEN_SCIENCE_INPUT_DIR = options.inputRoot
    else delete shellEnv.OPEN_SCIENCE_INPUT_DIR
  } catch (error) {
    throw new ShellPreparationError({
      stdout: '',
      stderr: error instanceof Error ? error.message : String(error),
      exitCode: null
    })
  }

  const platform = hostPlatform
  // Probe PATH-controlled executables only inside the workload sandbox. The ordinary backend
  // Node is also the packaged client Node; Electron's executable is not an npm interpreter.
  const fallbackNodeDirectory =
    options.processSandbox &&
    runtimeBinding.kind === 'native-posix' &&
    !process.versions.electron &&
    process.allowedNodeEnvironmentFlags.has('--use-env-proxy')
      ? dirname(process.execPath)
      : undefined
  let launchCommand = options.launchCommand ?? options.command
  if (fallbackNodeDirectory) {
    const quotedDirectory = `'${fallbackNodeDirectory.replaceAll("'", "'\\''")}'`
    launchCommand =
      `if ! node -e 'process.exit(process.allowedNodeEnvironmentFlags.has("--use-env-proxy") ? 0 : 1)' >/dev/null 2>&1; then\n` +
      `  export PATH=${quotedDirectory}:"$PATH"\n` +
      `fi\n${launchCommand}`
  }
  const invocation = resolveShellProcessInvocation(
    launchCommand,
    runtimeBinding,
    options.runtimeRoot,
    hostPlatform,
    Boolean(options.processSandbox)
  )
  const baseEnv = shellEnv
  const bundledNodeRoot =
    hostPlatform === 'win32' && runtimeBinding.kind === 'powershell'
      ? dirname(
          (runtimeBinding.version === '7.6'
            ? resolveWindowsNotebookRuntime()
            : resolveWindowsNotebookNodeRuntime()
          ).node
        )
      : undefined
  let sandboxed: Awaited<ReturnType<NotebookProcessSandbox['wrap']>> | undefined
  try {
    sandboxed = options.processSandbox
      ? await options.processSandbox.wrap({
          target: shellRuntimeSandboxTarget(runtimeBinding),
          executable: invocation.executable,
          args: invocation.args,
          env: baseEnv,
          pathEnvironment: {
            OPEN_SCIENCE_HANDOFF_DIR: options.handoffDir,
            ...workloadCacheEnv,
            NPM_CONFIG_PREFIX: shellEnv.NPM_CONFIG_PREFIX,
            NPM_CONFIG_CACHE: shellEnv.NPM_CONFIG_CACHE,
            ...(options.inputRoot ? { OPEN_SCIENCE_INPUT_DIR: options.inputRoot } : {})
          },
          cwd: options.cwd,
          commandText: options.command,
          ...(options.executionReference ? { executionReference: options.executionReference } : {}),
          sessionId: options.sessionId,
          projectId: options.projectId,
          runtime: 'bash',
          ...(windowsProtectionRequired !== undefined ? { windowsProtectionRequired } : {}),
          ...(options.windowsShellControlPipe
            ? { windowsShellControlPipe: options.windowsShellControlPipe }
            : {}),
          ...(platform === 'win32' && runtimeBinding.kind === 'powershell'
            ? { superviseProcessTree: true }
            : {}),
          filesystem: {
            readOnlyRoots: [
              options.runtimeRoot,
              ...(fallbackNodeDirectory ? [fallbackNodeDirectory] : []),
              ...(bundledNodeRoot ? [bundledNodeRoot] : []),
              ...(options.inputRoot ? [options.inputRoot] : []),
              ...(runtimeBinding.kind === 'wsl2-bash'
                ? []
                : [
                    dirname(invocation.executable),
                    ...(runtimePlatform === 'win32'
                      ? []
                      : [...environmentPathRoots(baseEnv, runtimePlatform), ...npmReadRoots])
                  ])
            ],
            ...(runtimePlatform === 'win32'
              ? { optionalReadOnlyRoots: environmentPathRoots(baseEnv, runtimePlatform) }
              : {}),
            readWriteRoots: [
              // A retained Shell cwd must not promote a read-only or ungranted directory.
              ...(options.notebookSessionRoot ? [options.notebookSessionRoot] : []),
              options.handoffDir,
              notebookWorkloadCacheRoot(options.runtimeRoot),
              shellEnv.NPM_CONFIG_PREFIX!
            ],
            deniedReadRoots: options.protectedDirs ?? [],
            deniedWriteRoots: [
              ...(options.inputRoot ? [options.inputRoot] : []),
              ...(options.protectedDirs ?? [])
            ]
          },
          ...(options.signal ? { signal: options.signal } : {})
        })
      : undefined
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    if (error instanceof ProcessTreeUnavailableError) {
      throw new ShellPreparationError({
        stdout: '',
        stderr: message,
        exitCode: null,
        runtimeStatus: 'unavailable',
        errorCode: 'shell-runtime-unavailable',
        recovery: { execution: 'not-started', retryAfter: 'runtime-ready' }
      })
    }
    if (message.startsWith('SHELL_CLEANUP_INCOMPLETE:')) {
      const retryCleanup =
        error instanceof Error &&
        'retryCleanup' in error &&
        typeof error.retryCleanup === 'function'
          ? (error.retryCleanup.bind(error) as () => Promise<boolean>)
          : undefined
      throw new ShellPreparationError(
        {
          stdout: '',
          stderr: message,
          exitCode: null,
          shellCommandState: 'not-submitted',
          executionStarted: false,
          ...(options.signal?.aborted ? { cancelled: true } : {}),
          errorCode: 'shell-cleanup-incomplete',
          ownedTreeReaped: false,
          stopFailure: { stage: 'unknown' }
        },
        retryCleanup
      )
    }
    if (runtimeBinding.kind !== 'wsl2-bash') throw error
    if (options.signal?.aborted) {
      throw new ShellPreparationError({
        stdout: '',
        stderr: 'Shell command was cancelled.',
        exitCode: null,
        cancelled: true
      })
    }
    if (message.startsWith(SHELL_NETWORK_TRANSPORT_UNSUPPORTED_PREFIX)) {
      throw new ShellPreparationError({
        stdout: '',
        stderr: message,
        exitCode: null,
        errorCode: 'shell-network-transport-unsupported',
        recovery: { execution: 'not-started', retryAfter: 'runtime-ready' }
      })
    }
    throw new ShellPreparationError({
      stdout: '',
      stderr: 'SHELL_RUNTIME_UNAVAILABLE: The selected WSL2 Bash runtime is unavailable.',
      exitCode: null,
      runtimeStatus: 'unavailable',
      errorCode: 'shell-runtime-unavailable',
      recovery: { execution: 'not-started', retryAfter: 'runtime-ready' }
    })
  }
  return {
    platform,
    invocation,
    baseEnv,
    sandboxed,
    deferExecution: options.deferExecution,
    endSandboxExecution: options.deferExecution ? undefined : sandboxed?.beginExecution?.()
  }
}

const disposePreparedShellLaunch = (prepared: PreparedShellLaunch): void => {
  prepared.endSandboxExecution?.()
  void prepared.sandboxed
    ?.cleanup(
      'cancel',
      withNotebookSandboxProcessState({ processesTerminated: true }, 'never-started')
    )
    .catch(() => undefined)
}

const runShellCommand = (
  options: NotebookShellProcessRequest & {
    platform?: NodeJS.Platform
    processSandbox?: NotebookProcessSandbox
    claimProcess?: (child: ChildProcess, platform: NodeJS.Platform) => () => void
    prepareProcessOwnership?: (options: { hosted: boolean }) => ShellProcessLaunchOwnership
    sessionEnv?: SessionEnvironment
    preparedLaunch?: PreparedShellLaunch
    terminateTree?: (process: ChildProcess) => Promise<ProcessTreeKillResult>
    previewAvailable?: () => boolean
    onProcess?: (
      child: ChildProcessWithoutNullStreams,
      windowsProcessControl?: WindowsShellProcessControl
    ) => void
    onCleanupRetry?: (
      retry: (requestTermination?: boolean) => Promise<NotebookSandboxCleanupResult>
    ) => void
    configRoot?: string
  }
): Promise<NotebookShellResult> => {
  const run = async (): Promise<NotebookShellResult> => {
    if (options.signal?.aborted) {
      if (options.preparedLaunch) disposePreparedShellLaunch(options.preparedLaunch)
      return {
        stdout: '',
        stderr: 'Shell command was cancelled.',
        exitCode: null,
        cancelled: true
      }
    }

    const runtimeBinding = options.runtimeBinding ?? defaultShellRuntimeBinding(options.platform)
    const runtimePlatform = shellRuntimePlatform(runtimeBinding, options.platform)
    const timeoutMs = options.timeoutMs ?? NOTEBOOK_SHELL_DEFAULT_TIMEOUT_MS
    const oneShotWsl =
      runtimeBinding.kind === 'wsl2-bash' && !options.preparedLaunch?.deferExecution
    const prepared =
      options.preparedLaunch ??
      (await prepareShellLaunch(
        oneShotWsl
          ? {
              ...options,
              launchCommand:
                'printf \'\\000open-science-wsl-ready\\000\'; IFS= read -r __os_once; eval "$__os_once"',
              deferExecution: true
            }
          : options,
        options.platform,
        options.processSandbox
      ))
    const { platform, invocation, baseEnv, sandboxed } = prepared
    let endSandboxExecution = prepared.endSandboxExecution
    const cleanupCompleted = (result: NotebookSandboxCleanupResult): boolean =>
      result.processesTerminated && result.networkClosed && result.temporaryResourcesRemoved
    let sandboxCleanupPromise: Promise<NotebookSandboxCleanupResult> | undefined
    let cleanupEvidence: NotebookSandboxCleanupResult | undefined
    const cleanupSandbox = async (
      reason: NotebookSandboxCleanupReason,
      processOutcome: NotebookSandboxProcessOutcome
    ): Promise<NotebookSandboxCleanupResult> => {
      if (!sandboxCleanupPromise) {
        sandboxCleanupPromise =
          sandboxed?.cleanup(reason, processOutcome) ??
          Promise.resolve({
            processesTerminated: processOutcome.processesTerminated,
            networkClosed: true,
            temporaryResourcesRemoved: true
          })
      }
      try {
        const result = await sandboxCleanupPromise
        cleanupEvidence = result
        if (!cleanupCompleted(result) && !result.fileCleanupDetached)
          sandboxCleanupPromise = undefined
        return result
      } catch (error) {
        sandboxCleanupPromise = undefined
        cleanupEvidence = undefined
        throw error
      }
    }
    const cleanupSandboxWithRetry = async (
      reason: NotebookSandboxCleanupReason,
      processOutcome: NotebookSandboxProcessOutcome
    ): Promise<NotebookSandboxCleanupResult> => {
      const firstResult = await cleanupSandbox(reason, processOutcome)
      if (runtimeBinding.kind !== 'wsl2-bash' || cleanupCompleted(firstResult)) return firstResult
      return cleanupSandbox(reason, processOutcome)
    }
    const withIncompleteCleanup = (result: NotebookShellResult): NotebookShellResult => ({
      ...result,
      ownedTreeReaped: false,
      stopFailure: cleanupEvidence ? shellStopFailureFor(cleanupEvidence) : { stage: 'unknown' },
      ...(cleanupEvidence?.temporaryCleanupId
        ? { temporaryCleanupId: cleanupEvidence.temporaryCleanupId }
        : {}),
      ...(cleanupEvidence?.fileCleanupDetached ? { fileCleanupDetached: true } : {})
    })

    if (options.signal?.aborted) {
      endSandboxExecution?.()
      const cleanupAbortedLaunch = (): Promise<NotebookSandboxCleanupResult> =>
        cleanupSandboxWithRetry(
          'cancel',
          withNotebookSandboxProcessState({ processesTerminated: true }, 'never-started')
        )
      options.onCleanupRetry?.(cleanupAbortedLaunch)
      let cleanupResult: NotebookSandboxCleanupResult | undefined
      try {
        cleanupResult = await cleanupAbortedLaunch()
      } catch {
        cleanupResult = undefined
      }
      const cancelled: NotebookShellResult = {
        stdout: '',
        stderr: 'Shell command was cancelled.',
        exitCode: null,
        cancelled: true
      }
      return cleanupResult && cleanupCompleted(cleanupResult)
        ? cancelled
        : withIncompleteCleanup(cancelled)
    }

    let spawnAdmission:
      ReturnType<NonNullable<NonNullable<typeof sandboxed>['beginSpawn']>> | undefined
    let processTreeOwnership: ReturnType<typeof createPosixProcessTreeOwnership>
    const launchOwnership = options.prepareProcessOwnership?.({
      hosted: platform === 'win32' && Boolean(sandboxed?.confirmProcessTreeTermination)
    })
    const ownershipHost = launchOwnership?.host
    const requestNativeTermination = sandboxed?.requestProcessTreeTermination
    const confirmNativeTermination = sandboxed?.confirmProcessTreeTermination
    const directPowerShell = !sandboxed && runtimeBinding.kind === 'powershell'
    const windowsJobName =
      platform === 'win32' &&
      process.platform === 'win32' &&
      options.onProcess &&
      runtimeBinding.kind !== 'wsl2-bash' &&
      (directPowerShell || (requestNativeTermination && confirmNativeTermination))
        ? `Local\\OpenScience.Notebook.${randomUUID()}`
        : undefined
    let windowsJobReaped = false
    const reapShellJob = async (): Promise<ProcessTreeKillResult> => {
      try {
        if (!windowsJobReaped && windowsJobName && (await reapWindowsOwnedJob(windowsJobName))) {
          // Direct PowerShell has no supervisor receipt. Verify the original Job handle itself.
          windowsJobReaped =
            !directPowerShell || inspectWindowsChildJobProcessIds(child)?.length === 0
        }
        // Job accounting can reach zero before the interpreter releases its working directory.
        if (directPowerShell && windowsJobReaped && child.exitCode === null) {
          await once(child, 'exit', { signal: AbortSignal.timeout(3_000) })
        }
      } catch {
        return { reaped: false }
      }
      return { reaped: windowsJobReaped }
    }
    // A fast macOS command can exit before native identity capture. Keep the detached leader alive
    // until it is tracked, using a separate pipe so persistent interpreters retain their stdin.
    const gateLaunch = platform === 'darwin' && process.platform === 'darwin'
    let child: ChildProcessWithoutNullStreams
    try {
      await options.executionAdmission?.prepare('create')
      options.signal?.throwIfAborted()
      options.executionAdmission?.assertCurrent('create')
      options.sessionEnv?.assertCurrent()
      spawnAdmission = sandboxed?.beginSpawn?.()
      processTreeOwnership = createPosixProcessTreeOwnership(sandboxed?.env ?? baseEnv, platform)
      const executable = ownershipHost
        ? process.execPath
        : (sandboxed?.executable ?? invocation.executable)
      const args = ownershipHost
        ? [
            '--disable-warning=UNDICI-EHPA',
            ownershipHost.path,
            ownershipHost.pendingPath,
            ownershipHost.receiptId,
            '--restore-electron-run-as-node',
            JSON.stringify(processTreeOwnership.env?.ELECTRON_RUN_AS_NODE ?? null),
            sandboxed?.executable ?? invocation.executable,
            ...(sandboxed?.args ?? invocation.args)
          ]
        : (sandboxed?.args ?? invocation.args)
      const spawnOptions = {
        cwd: options.cwd,
        env: {
          ...processTreeOwnership.env,
          ...(ownershipHost ? nodeRuntimeEnvironment() : {}),
          ...options.sessionEnv?.values
        },
        windowsHide: true
      }
      if (windowsJobName) {
        // The Job owns the whole launch from before it runs, even after the leader exits.
        child = spawnWindowsOwnedProcess(windowsJobName, executable, args, {
          ...spawnOptions,
          stdio: 'pipe'
        })
        registerProcessTreeOwnership(child, { terminate: reapShellJob, settled: () => {} })
      } else {
        child = spawn(
          gateLaunch ? '/bin/sh' : executable,
          gateLaunch
            ? [
                '-c',
                'IFS= read -r start <&3 && [ "$start" = start ] || exit 125; exec 3<&-; exec "$@"',
                'open-science-shell-start',
                executable,
                ...args
              ]
            : args,
          {
            ...spawnOptions,
            stdio: gateLaunch ? ['pipe', 'pipe', 'pipe', 'pipe'] : 'pipe',
            // POSIX uses a private process group and keeps its handle and streams referenced.
            detached: platform !== 'win32'
          }
        )
      }
    } catch (error) {
      launchOwnership?.abort()
      spawnAdmission?.notStarted()
      endSandboxExecution?.()
      const cleanupFailedLaunch = (): Promise<NotebookSandboxCleanupResult> =>
        cleanupSandboxWithRetry(
          'spawn-failed',
          withNotebookSandboxProcessState({ processesTerminated: true }, 'never-started')
        )
      options.onCleanupRetry?.(cleanupFailedLaunch)
      let complete = false
      try {
        complete = cleanupCompleted(await cleanupFailedLaunch())
      } catch {
        // The stable cleanup failure below preserves the executor's never-reject contract.
      }
      const result: NotebookShellResult = {
        stdout: '',
        stderr: error instanceof Error ? error.message : String(error),
        exitCode: error instanceof NotebookExecutionAdmissionError ? 1 : null,
        ...(complete && error instanceof NotebookFolderPermissionsChangedError
          ? { retryWithCurrentGrants: true, kernelDispatched: false, executionStarted: false }
          : {}),
        ...(options.signal?.aborted ? { cancelled: true } : {}),
        ...(error instanceof NotebookExecutionAdmissionError
          ? { kernelDispatched: false, executionStarted: false, recovery: error.recovery }
          : {})
      }
      return complete ? result : withIncompleteCleanup(result)
    }
    spawnAdmission?.started()
    if (platform !== 'win32' && process.platform !== 'win32')
      trackOwnedPosixProcessTree(child, processTreeOwnership.token)

    return new Promise((resolve) => {
      let guestPolicy: import('./execution-admission').NotebookMemoryPolicyPort | undefined
      let releaseProcessOwnership: (() => void) | undefined
      try {
        if (gateLaunch && child.pid !== undefined && !capturePosixProcessTreeIdentity(child)) {
          child.stdio[3]?.destroy()
          throw new Error('Shell launch ownership could not be confirmed.')
        }
        releaseProcessOwnership = launchOwnership
          ? launchOwnership.claim(child, platform)
          : options.claimProcess?.(child, platform)
      } catch (error) {
        if (
          platform === 'win32' &&
          child.pid !== undefined &&
          launchOwnership &&
          sandboxed &&
          (sandboxed.confirmProcessTreeTermination || runtimeBinding.kind === 'wsl2-bash')
        ) {
          // A supervisor or WSL launcher can exit before the separate start-identity query. Keep
          // the durable intent and real result; native tree proof or exact WSL guest cleanup must
          // still succeed in finish() before the intent is released.
          releaseProcessOwnership = launchOwnership.abort
        } else {
          // spawn can emit its error asynchronously after the missing PID made claim fail.
          child.once('error', () => undefined)
          let reaped = false
          // A failed spawn has no process to signal; a no-PID handle must never reach POSIX kill.
          const childNeverStarted = child.pid === undefined
          const termination = childNeverStarted
            ? Promise.resolve({ reaped: true })
            : terminateProcessTree(child)
          void termination
            .then((result) => {
              reaped = result.reaped
              if (reaped) launchOwnership?.abort()
            })
            .catch(() => {
              // Retain the ownership receipt when cleanup cannot prove that the child tree is gone.
            })
            .finally(async () => {
              endSandboxExecution?.()
              try {
                if (reaped)
                  reaped = cleanupCompleted(
                    await cleanupSandboxWithRetry(
                      'spawn-failed',
                      withNotebookSandboxProcessState(
                        { processesTerminated: reaped },
                        childNeverStarted
                          ? 'never-started'
                          : reaped
                            ? 'started-and-reaped'
                            : 'termination-unknown'
                      )
                    )
                  )
              } catch {
                reaped = false
              }
              const result: NotebookShellResult = {
                stdout: '',
                stderr: error instanceof Error ? error.message : String(error),
                exitCode: null
              }
              resolve(reaped ? result : withIncompleteCleanup(result))
            })
          return
        }
      }
      const rawReady = Promise.withResolvers<void>()
      let rawReadyBuffer = ''
      let rawReadyPending = oneShotWsl
      let rawWaitingForNetwork = false
      let stdout = ''
      let stderr = ''
      let stdoutBytes = 0
      let stderrBytes = 0
      let truncated = false
      let settled = false
      // Timeout owns settlement even if Windows taskkill emits exit before its promise resolves.
      let timedOut = false
      let cancelled = false
      let exited = false
      let failed = false
      let nativeTreeReaped = false
      const windowsProcessControl: WindowsShellProcessControl | undefined = windowsJobName
        ? {
            hasLiveProcess: () =>
              !nativeTreeReaped && !windowsJobReaped && hasVerifiedWindowsProcessTreeMember(child),
            hasReapedProcessTree: () => nativeTreeReaped || windowsJobReaped,
            forceClose: async () => {
              if (await requestNativeTermination?.().catch(() => false)) nativeTreeReaped = true
              // A Job handle can prove process exit after a supervisor failure. Keep sandbox
              // cleanup pending until the sandbox supplies its own terminal proof.
              else if (hasVerifiedWindowsProcessTreeMember(child)) await reapShellJob()
            }
          }
        : undefined

      const finish = async (
        result: NotebookShellResult,
        cleanupReason: NotebookSandboxCleanupReason,
        processOutcome: NotebookSandboxProcessOutcome
      ): Promise<void> => {
        if (settled) return
        settled = true
        guestPolicy?.dispose?.()
        unsubscribeNetworkWait?.()
        timeoutTimer.cancel()
        options.signal?.removeEventListener('abort', abort)
        // A receipt is removal authority and recovery evidence. Keep it whenever full-tree teardown
        // cannot be proved so startup recovery can retry and new work remains fenced fail-closed.
        endSandboxExecution?.()
        const normalized =
          runtimeBinding.kind === 'powershell'
            ? normalizePowerShellStderr(result.stderr, runtimePlatform)
            : result.stderr
        const stderr = sandboxed ? sandboxed.annotateStderr(normalized, result.stdout) : normalized
        let complete = false
        try {
          const nativeProcessState =
            processOutcome.processState === 'never-started'
              ? processOutcome.processState
              : await sandboxed?.confirmProcessState?.().catch(() => undefined)
          const processesTerminated =
            nativeProcessState !== undefined
              ? nativeProcessState !== 'termination-unknown'
              : confirmNativeTermination
                ? await confirmNativeTermination().catch(() => false)
                : processOutcome.processesTerminated
          // Retain the original native owner's one-time proof for late reconciliation. Once
          // verified, receipt removal may retry without consuming that proof or signalling a PID.
          nativeTreeReaped = processesTerminated
          // The Windows supervisor publishes Job-empty proof before releasing its ACL lease.
          // Keep the trust file and command directory until that exact host finishes restoring ACLs.
          const waitForSupervisorExit = async (): Promise<void> => {
            if (
              platform === 'win32' &&
              sandboxed?.processTreeProof &&
              child.pid !== undefined &&
              child.exitCode === null &&
              child.signalCode === null
            ) {
              await new Promise<void>((resolve) => child.once('exit', () => resolve()))
            }
          }
          if (nativeTreeReaped) await waitForSupervisorExit()
          const cleanupOutcome: NotebookSandboxProcessOutcome = withNotebookSandboxProcessState(
            {
              processesTerminated,
              ...(processesTerminated && platform === 'win32' && sandboxed?.processTreeProof
                ? {
                    releaseShellProcessOwnership: () => {
                      releaseProcessOwnership?.()
                      releaseProcessOwnership = undefined
                    }
                  }
                : {}),
              ...(!processesTerminated && confirmNativeTermination
                ? {
                    confirmTermination: async () => {
                      if (
                        !nativeTreeReaped &&
                        (await confirmNativeTermination().catch(() => false))
                      )
                        nativeTreeReaped = true
                      if (nativeTreeReaped) {
                        await waitForSupervisorExit()
                        releaseProcessOwnership?.()
                      }
                      return nativeTreeReaped
                    }
                  }
                : !processesTerminated && runtimeBinding.kind === 'native-posix'
                  ? {
                      confirmTermination: async () => {
                        const { reaped } = await terminateShellOnTimeout(
                          child,
                          platform,
                          options.terminateTree
                        )
                        if (reaped) releaseProcessOwnership?.()
                        return reaped
                      }
                    }
                  : {})
            },
            processesTerminated
              ? nativeProcessState === 'never-started' ||
                processOutcome.processState === 'never-started'
                ? 'never-started'
                : sandboxed?.confirmProcessState
                  ? 'started-and-reaped'
                  : !sandboxed || runtimeBinding.kind === 'native-posix'
                    ? 'started-and-reaped'
                    : 'termination-unknown'
              : 'termination-unknown'
          )
          const retryCleanup = async (
            requestTermination = false
          ): Promise<NotebookSandboxCleanupResult> => {
            // Admission can verify the original proof. Only an explicit stop can request it again.
            if (requestTermination && !nativeTreeReaped) {
              if (requestNativeTermination) {
                nativeTreeReaped = await requestNativeTermination().catch(() => false)
              } else if (windowsJobName && directPowerShell) {
                nativeTreeReaped = (await terminateShellOnTimeout(child, platform)).reaped
              }
            }
            const outcome =
              nativeTreeReaped && !processesTerminated
                ? withNotebookSandboxProcessState(
                    { processesTerminated: true },
                    'started-and-reaped'
                  )
                : cleanupOutcome
            const evidence = await cleanupSandboxWithRetry(cleanupReason, outcome)
            if (cleanupCompleted(evidence)) releaseProcessOwnership?.()
            return evidence
          }
          options.onCleanupRetry?.(retryCleanup)
          complete = cleanupCompleted(await retryCleanup())
        } catch {
          complete = false
        }
        const normalizedResult = {
          ...result,
          ...(cleanupReason === 'timeout' ? { timedOut: true as const } : {}),
          stderr: sandboxed?.networkApprovalRetryRequired?.()
            ? `${stderr}\n${NOTEBOOK_NETWORK_APPROVAL_RETRY_MESSAGE}`
            : stderr
        }
        resolve(complete ? normalizedResult : withIncompleteCleanup(normalizedResult))
      }

      const terminateAndFinish = (
        result: NotebookShellResult,
        cleanupReason: 'cancel' | 'timeout'
      ): void => {
        // Let the native supervisor prove its Job empty before fallback can terminate it.
        const nativeTeardown = requestNativeTermination
          ? requestNativeTermination().catch(() => false)
          : Promise.resolve(false)
        void nativeTeardown.then((nativeReaped) => {
          if (nativeReaped) {
            void finish(
              result,
              cleanupReason,
              withNotebookSandboxProcessState({ processesTerminated: true }, 'started-and-reaped')
            )
            return
          }
          void terminateShellOnTimeout(child, platform, options.terminateTree).then(
            ({ reaped }) => {
              void finish(
                result,
                cleanupReason,
                withNotebookSandboxProcessState(
                  { processesTerminated: reaped },
                  reaped && !sandboxed?.confirmProcessTreeTermination
                    ? 'started-and-reaped'
                    : 'termination-unknown'
                )
              )
            }
          )
        })
      }

      const abort = (): void => {
        if (settled || timedOut || cancelled || exited || failed) return
        const reason = options.signal?.reason
        timedOut = reason instanceof ShellCellTimeout
        cancelled = !timedOut
        const transportFailed = reason instanceof ShellCellTransportError
        const diagnostic =
          timedOut || transportFailed ? reason.message : 'Shell command was cancelled.'
        timeoutTimer.cancel()
        terminateAndFinish(
          {
            stdout,
            stderr: stderr + `${stderr && !stderr.endsWith('\n') ? '\n' : ''}${diagnostic}`,
            exitCode: null,
            ...(cancelled && !transportFailed ? { cancelled: true } : {})
          },
          timedOut ? 'timeout' : 'cancel'
        )
      }

      const timeoutTimer = new ExecutionDeadline(
        timeoutMs,
        () => {
          if (settled || cancelled || exited || failed) return
          timedOut = true
          const timeoutResult: NotebookShellResult = {
            stdout,
            stderr:
              stderr +
              `${stderr && !stderr.endsWith('\n') ? '\n' : ''}Shell command timed out after ${timeoutMs}ms.`,
            exitCode: null,
            ...(truncated ? { truncated: true } : {})
          }
          terminateAndFinish(timeoutResult, 'timeout')
        },
        prepared.deferExecution === true
      )
      const unsubscribeNetworkWait = prepared.deferExecution
        ? undefined
        : sandboxed?.onNetworkWaitChange?.((waiting) => timeoutTimer.setPaused(waiting))

      options.signal?.addEventListener('abort', abort, { once: true })
      if (options.signal?.aborted) abort()

      child.stdout!.setEncoding('utf8')
      child.stderr!.setEncoding('utf8')
      const appendOutput = (
        current: string,
        chunk: string,
        remainingBytes: number,
        updateBytes: (captured: number) => void
      ): string => {
        const limited = limitUtf8(chunk, remainingBytes)
        updateBytes(Buffer.byteLength(limited.text, 'utf8'))
        truncated ||= limited.truncated
        return current + limited.text
      }
      child.stdout!.on('data', (chunk: string) => {
        if (rawReadyPending) {
          rawReadyBuffer += chunk
          const marker = '\0open-science-wsl-ready\0'
          const index = rawReadyBuffer.indexOf(marker)
          if (index < 0) {
            if (rawReadyBuffer.length > 4096) abort()
            return
          }
          chunk = rawReadyBuffer.slice(index + marker.length)
          rawReadyBuffer = ''
          rawReadyPending = false
          rawReady.resolve()
        }
        if (options.onProcess) return
        stdout = appendOutput(
          stdout,
          chunk,
          NOTEBOOK_TEXT_LIMIT_BYTES - NOTEBOOK_DIAGNOSTIC_RESERVE_BYTES - stdoutBytes,
          (captured) => {
            stdoutBytes += captured
          }
        )
      })
      child.stderr!.on('data', (chunk: string) => {
        if (options.onProcess) return
        stderr = appendOutput(
          stderr,
          chunk,
          NOTEBOOK_DIAGNOSTIC_RESERVE_BYTES - SHELL_TIMEOUT_MESSAGE_RESERVE_BYTES - stderrBytes,
          (captured) => {
            stderrBytes += captured
          }
        )
      })
      const processError = (error: Error): void => {
        if (settled || timedOut || cancelled || exited || failed) return
        failed = true
        timeoutTimer.cancel()
        void terminateShellOnTimeout(child, platform, options.terminateTree).then(({ reaped }) => {
          void finish(
            {
              stdout,
              stderr: stderr || error.message,
              exitCode: null,
              ...(truncated ? { truncated: true } : {})
            },
            'spawn-failed',
            withNotebookSandboxProcessState(
              { processesTerminated: reaped },
              child.pid === undefined
                ? 'never-started'
                : reaped
                  ? 'started-and-reaped'
                  : 'termination-unknown'
            )
          )
        })
      }
      child.once('error', processError)
      if (oneShotWsl) child.stdin.once('error', processError)
      const launchGate = gateLaunch ? child.stdio[3] : undefined
      launchGate?.once('error', processError)
      child.once('exit', (code) => {
        if (timedOut || cancelled || exited || failed) return
        exited = true
        if (rawReadyPending && rawReadyBuffer) stdout += rawReadyBuffer
        timeoutTimer.cancel()
        if (sandboxed?.confirmProcessTreeTermination) {
          // The helper has already stopped its Job Object. Its proof, not an absent/reused PID or
          // a successful leader exit, establishes full-tree termination in finish().
          void finish(
            { stdout, stderr, exitCode: code, ...(truncated ? { truncated: true } : {}) },
            'exit',
            withNotebookSandboxProcessState({ processesTerminated: false }, 'termination-unknown')
          )
          return
        }
        void terminateShellOnTimeout(child, platform, options.terminateTree).then(({ reaped }) => {
          // Owned Windows launches must prove the whole Job empty even after the leader exits.
          // Preserve legacy exit handling for unowned, normally exiting PowerShell invocations.
          const processesTerminated =
            reaped ||
            (!windowsJobName &&
              platform === 'win32' &&
              runtimeBinding.kind === 'powershell' &&
              code !== null)
          void finish(
            { stdout, stderr, exitCode: code, ...(truncated ? { truncated: true } : {}) },
            'exit',
            withNotebookSandboxProcessState(
              { processesTerminated },
              processesTerminated ? 'started-and-reaped' : 'termination-unknown'
            )
          )
        })
      })
      if (oneShotWsl) {
        void (async () => {
          const readyTimer = setTimeout(() => {
            abort()
            rawReady.resolve()
          }, 5_000)
          try {
            await rawReady.promise
          } finally {
            clearTimeout(readyTimer)
          }
          if (settled || exited || failed || cancelled) return
          const probe = sandboxed?.memoryProbe
          if (!probe || !options.executionAdmission?.withExecutionDomain)
            throw new NotebookExecutionAdmissionError(
              'NOTEBOOK_MEMORY_UNAVAILABLE',
              'The original WSL execution has no trusted memory admission.'
            )
          guestPolicy = await createWslExecutionMemoryPolicy(probe, options.configRoot)
          const admission = options.executionAdmission.withExecutionDomain(
            guestPolicy,
            probe.executionScope
          )
          await admission.prepare('dispatch')
          options.signal?.throwIfAborted()
          admission.assertCurrent('dispatch')
          const encoded = Buffer.from(options.command, 'utf8').toString('base64')
          endSandboxExecution = sandboxed?.beginExecution?.({
            commandText: options.command,
            executionReference: options.executionReference,
            signal: options.signal,
            onNetworkWaitChange: (waiting) => {
              rawWaitingForNetwork = waiting
              timeoutTimer.setPaused(waiting)
            }
          })
          admission.assertCurrent('dispatch')
          child.stdin.end(`eval "$(printf %s '${encoded}' | base64 -d)"\n`)
          timeoutTimer.setPaused(rawWaitingForNetwork)
        })().catch((error: unknown) => {
          if (settled || exited || failed) return
          failed = true
          void terminateShellOnTimeout(child, platform, options.terminateTree).then(({ reaped }) =>
            finish(
              {
                stdout,
                stderr: error instanceof Error ? error.message : String(error),
                exitCode: 1,
                kernelDispatched: false,
                executionStarted: false,
                ...(error instanceof NotebookExecutionAdmissionError
                  ? { recovery: error.recovery }
                  : {})
              },
              'cancel',
              withNotebookSandboxProcessState(
                { processesTerminated: reaped },
                reaped ? 'started-and-reaped' : 'termination-unknown'
              )
            )
          )
        })
      }
      if (gateLaunch && !cancelled) {
        if (launchGate && 'end' in launchGate) launchGate.end('start\n')
        else processError(new Error('Shell launch ownership pipe is unavailable.'))
      }
      if (options.onProcess) {
        timeoutTimer.cancel()
        options.onProcess(child, windowsProcessControl)
      }
    })
  }

  return run().catch((error: unknown) =>
    error instanceof ShellPreparationError
      ? error.result
      : {
          stdout: '',
          stderr: error instanceof Error ? error.message : String(error),
          exitCode: null
        }
  )
}

// Each lane owns a live interpreter; runShellCommand remains the one-shot spawn/cleanup owner.
class NotebookShellProcessAdapter implements NotebookShellProcess {
  private readonly sessions = new Map<string, ShellCellSession>()
  private readonly pendingDispatches = new Map<string, { count: number }>()

  private sessionKey(request: ShellDispatchScope): string {
    return JSON.stringify([
      request.projectId,
      request.sessionId,
      request.laneKey ?? request.notebookSessionRoot,
      captureShellRuntimeBinding(
        request.runtimeBinding ?? defaultShellRuntimeBinding(this.platform)
      )
    ])
  }

  captureDispatch(request: ShellDispatchScope): NotebookShellDispatchBinding | undefined {
    const runtime = request.runtimeBinding ?? defaultShellRuntimeBinding(this.platform)
    if (this.platform !== 'win32' || runtime.kind !== 'powershell' || !this.processSandbox)
      return undefined
    const key = this.sessionKey(request)
    const binding = this.pendingDispatches.get(key) ?? { count: 0 }
    this.pendingDispatches.set(key, binding)
    binding.count++
    let released = false
    return {
      isCurrent: () => !released && this.pendingDispatches.get(key) === binding,
      release: () => {
        if (released) return
        released = true
        if (--binding.count === 0 && this.pendingDispatches.get(key) === binding)
          this.pendingDispatches.delete(key)
      }
    }
  }
  memoryPolicy(
    executionScope: string
  ): import('./execution-admission').NotebookMemoryPolicyPort | undefined {
    for (const session of this.sessions.values()) {
      const policy = session.executionMemoryPolicy(executionScope)
      if (policy) return policy
    }
    return undefined
  }
  resources(): NotebookOwnedResource[] {
    return Array.from(this.sessions, ([key, session]) => {
      const processIdentity = session.monitoredProcess?.identity
      return {
        identity: session,
        activeWorkIdentity: session.activeWorkIdentity,
        processIdentity,
        hasLiveProcess: () => session.hasLiveProcess(processIdentity),
        group: 'shell',
        kind: session.identity.runtimeBinding?.kind,
        phase: session.resourcePhase,
        startedAt: session.startedAt,
        projectId: session.identity.projectId,
        sessionId: session.identity.sessionId,
        laneKey: session.identity.laneKey,
        sampleMemory: session.sampleMemory,
        ...(session.identity.runtimeBinding?.kind === 'wsl2-bash'
          ? {}
          : { executionDomain: 'host' as const }),
        release: async (force) => {
          if (
            processIdentity &&
            session.monitoredProcess &&
            session.monitoredProcess.identity !== processIdentity
          )
            return { reaped: false, error: new Error(SHELL_CLEANUP_INCOMPLETE_MESSAGE) }
          const result = await session.shutdown({
            forceIdentity: force ? processIdentity : undefined
          })
          if (result.reaped && this.sessions.get(key) === session) this.sessions.delete(key)
          return result
        }
      }
    })
  }

  monitoredProcesses(): import('./process-monitor').MonitoredInterpreter[] {
    return [...this.sessions].flatMap(([key, session]) => {
      const observed = session.monitoredProcess
      if (!observed) return []
      return [
        {
          processKey: 'shell',
          projectId: session.identity.projectId,
          sessionId: session.identity.sessionId,
          lane: session.identity.laneKey ?? 'root',
          kind: 'shell' as const,
          environment: session.identity.runtimeBinding?.kind,
          startedAt: session.startedAt,
          ...observed,
          hasLiveProcess: () => session.hasLiveProcess(observed.identity),
          terminate: async (force) => {
            if (
              this.sessions.get(key) !== session ||
              session.monitoredProcess?.identity !== observed.identity
            )
              throw new Error('Shell process changed. Refresh the list.')
            const result = await session.shutdown({
              forceIdentity: force ? observed.identity : undefined,
              requestTermination: true
            })
            if (!result.reaped) throw new Error(SHELL_CLEANUP_INCOMPLETE_MESSAGE)
            if (this.sessions.get(key) === session) this.sessions.delete(key)
          }
        }
      ]
    })
  }
  idleProcesses(): Array<IdleInterpreter & { laneKey?: string }> {
    return [...this.sessions]
      .filter(([, session]) => session.isLive)
      .map(([key, session]) => ({
        identity: session,
        projectId: session.identity.projectId,
        sessionId: session.identity.sessionId,
        laneKey: session.identity.laneKey,
        group: 'shell',
        ...(session.identity.runtimeBinding?.kind === 'wsl2-bash'
          ? {}
          : { executionDomain: 'host' as const }),
        lastUsedAt: session.lastUsedAt,
        release: async (stillIdle) => {
          if (!stillIdle() || this.sessions.get(key) !== session) return false
          const result = await session.shutdown()
          if (!result.reaped) throw new Error(SHELL_CLEANUP_INCOMPLETE_MESSAGE)
          if (this.sessions.get(key) === session) this.sessions.delete(key)
          return true
        }
      }))
  }
  constructor(
    private readonly platform: NodeJS.Platform = process.platform,
    private readonly processSandbox?: NotebookProcessSandbox,
    private readonly processOwnership?: {
      claim(
        child: ChildProcess,
        metadata: {
          runId: string
          projectId: string
          sessionId: string
          platform: NodeJS.Platform
        }
      ): () => void
      beginLaunch?(metadata: {
        runId: string
        projectId: string
        sessionId: string
        platform?: NodeJS.Platform
        hosted?: boolean
      }): ShellProcessLaunchOwnership
    },
    private readonly configRoot?: string
  ) {}

  async prepareEnvironment(
    request: Pick<
      NotebookShellProcessRequest,
      'handoffDir' | 'runtimeRoot' | 'runtimeBinding' | 'signal'
    >
  ): Promise<NodeJS.ProcessEnv> {
    const binding = request.runtimeBinding ?? defaultShellRuntimeBinding(this.platform)
    request.signal?.throwIfAborted()
    try {
      await prepareWindowsShellRuntime(this.platform, binding, this.processSandbox, request.signal)
    } finally {
      request.signal?.throwIfAborted()
    }
    return buildShellEnv(
      request.handoffDir,
      shellRuntimePlatform(binding, this.platform),
      process.env,
      request.runtimeRoot,
      prepareNotebookWorkloadCache(request.runtimeRoot),
      binding,
      this.platform
    )
  }

  async prepare(request: NotebookShellProcessRequest): Promise<{
    execute(signal?: AbortSignal): Promise<NotebookShellResult>
    dispose(): void
  }> {
    const binding = this.captureDispatch(request)
    let consumed = false
    return {
      execute: (signal?: AbortSignal) => {
        if (consumed)
          return Promise.reject(new Error('Prepared Shell launch was already consumed.'))
        consumed = true
        try {
          if (binding && !binding.isCurrent()) return Promise.resolve(retiredShellDispatchResult())
          return this.execute({
            ...request,
            ...(signal ? { signal } : {})
          })
        } finally {
          binding?.release()
        }
      },
      dispose: () => {
        if (consumed) return
        consumed = true
        binding?.release()
      }
    }
  }

  async execute(request: NotebookShellProcessRequest): Promise<NotebookShellResult> {
    request = {
      ...request,
      runtimeBinding: request.runtimeBinding ?? defaultShellRuntimeBinding(this.platform)
    }
    // Keep the same sandbox, admission and cleanup pipeline. Never reuse a
    // shell that inherited a credential for another command.
    const sessionEnv = request.resolveSessionEnv?.(request)
    const env = sessionEnv?.values ?? {}
    const scoped = Object.keys(env).length > 0
    const key = scoped ? randomUUID() : this.sessionKey(request)
    let session = this.sessions.get(key)
    if (!session) {
      session = new ShellCellSession(
        request,
        async (cell, startup, signal, onProcess, controlPipe) => {
          let preparedLaunch: PreparedShellLaunch
          try {
            preparedLaunch = await prepareShellLaunch(
              {
                ...cell,
                signal,
                launchCommand: startup,
                deferExecution: true,
                windowsShellControlPipe: controlPipe
              },
              this.platform,
              this.processSandbox
            )
          } catch (error) {
            if (!(error instanceof ShellPreparationError)) throw error
            return {
              completion: Promise.resolve(error.result),
              retryCleanup: async () => ({ complete: (await error.retryCleanup?.()) === true }),
              beginExecution: () => () => undefined
            }
          }
          let retryCleanup:
            ((requestTermination?: boolean) => Promise<NotebookSandboxCleanupResult>) | undefined
          return {
            memoryProbe: preparedLaunch.sandboxed?.memoryProbe,
            folderPermissionsCurrent: preparedLaunch.sandboxed?.folderPermissionsCurrent,
            completion: runShellCommand({
              ...cell,
              signal,
              platform: this.platform,
              preparedLaunch,
              configRoot: this.configRoot,
              onProcess,
              onCleanupRetry: (retry) => {
                retryCleanup = retry
              },
              sessionEnv,
              ...this.ownershipClaim(cell)
            }),
            beginExecution: (request, onNetworkWaitChange) => {
              const end = preparedLaunch.sandboxed?.beginExecution?.({
                commandText: request.command,
                executionReference: request.executionReference,
                signal: request.signal,
                onNetworkWaitChange
              })
              return async () => {
                end?.()
                await preparedLaunch.sandboxed?.waitForNetworkApprovals?.()
                return preparedLaunch.sandboxed?.networkApprovalRetryRequired?.()
              }
            },
            annotateStderr: (stderr, stdout) =>
              preparedLaunch.sandboxed?.annotateStderr(stderr, stdout) ?? stderr,
            retryCleanup: async (requestTermination) => {
              const result = await retryCleanup?.(requestTermination)
              if (!result) return { complete: false }
              const complete =
                result.processesTerminated &&
                result.networkClosed &&
                result.temporaryResourcesRemoved
              return {
                complete,
                ...(result.fileCleanupDetached ? { fileCleanupDetached: true } : {}),
                ...(!complete ? { failure: shellStopFailureFor(result) } : {})
              }
            }
          }
        },
        async (cell) => {
          const mutation = detectManagedRuntimeMutation({
            source: cell.command,
            surface: cell.runtimeBinding?.kind === 'powershell' ? 'powershell' : 'bash',
            runtimeRoot: cell.runtimeRoot,
            cwd: cell.cwd,
            platform: shellRuntimePlatform(cell.runtimeBinding!, this.platform)
          })
          if (mutation) throw new Error(`MANAGED_RUNTIME_MUTATION_BLOCKED: ${mutation.message}`)
        },
        Boolean(this.processSandbox),
        this.configRoot,
        () => {
          if (this.sessions.get(key) !== session) return
          // The old cell has closed its write entrance before retiring this binding.
          this.sessions.delete(key)
          this.pendingDispatches.delete(key)
        }
      )
      this.sessions.set(key, session)
    }
    if (!scoped) return session.execute(request)
    let result: NotebookShellResult
    let reaped = false
    try {
      result = await session.execute(request)
    } finally {
      reaped = (await session.shutdown({ requestTermination: true })).reaped
      if (reaped) this.sessions.delete(key)
    }
    if (!reaped) throw new Error(SHELL_CLEANUP_INCOMPLETE_MESSAGE)
    const { stdout, stderr } = result
    return { ...result, ...maskSecretOutput({ stdout, stderr }, env) }
  }

  async shutdown(
    scope: { projectId?: string; sessionId?: string; laneKey?: string } = {}
  ): Promise<{ reaped: boolean }> {
    const selected = this.resources().filter(
      (resource) =>
        (scope.projectId === undefined || resource.projectId === scope.projectId) &&
        (scope.sessionId === undefined || resource.sessionId === scope.sessionId) &&
        (scope.laneKey === undefined || resource.laneKey === scope.laneKey)
    )
    const results = await releaseNotebookResources(selected)
    return { reaped: results.every(({ result }) => result.reaped) }
  }

  private ownershipClaim(request: NotebookShellProcessRequest): {
    claimProcess?: (child: ChildProcess, platform: NodeJS.Platform) => () => void
    prepareProcessOwnership?: (options: { hosted: boolean }) => ShellProcessLaunchOwnership
  } {
    if (!this.processOwnership || !request.runId) return {}
    if (this.processOwnership.beginLaunch) {
      return {
        prepareProcessOwnership: ({ hosted }) =>
          this.processOwnership!.beginLaunch!({
            runId: request.runId!,
            projectId: request.projectId,
            sessionId: request.sessionId,
            platform: this.platform,
            hosted: this.platform === 'win32' && hosted
          })
      }
    }
    return {
      claimProcess: (child: ChildProcess, platform: NodeJS.Platform) =>
        this.processOwnership!.claim(child, {
          runId: request.runId!,
          projectId: request.projectId,
          sessionId: request.sessionId,
          platform
        })
    }
  }
}

export {
  NotebookShellProcessAdapter,
  ShellPreparationError,
  buildShellEnv,
  normalizePowerShellStderr,
  resolveShellInvocation,
  resolveShellProcessInvocation,
  runShellCommand,
  terminateShellOnTimeout
}
export type { NotebookShellProcess, NotebookShellProcessRequest, NotebookShellResult }
