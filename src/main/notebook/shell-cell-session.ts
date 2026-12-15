import {
  createNotebookCellPreview,
  type NotebookCellPreview
} from '../../shared/notebook-process-monitor'
import { compilePowerShellCommand } from './powershell-native-capture'
import { hasVerifiedPosixProcessTreeMember, terminateProcessTree } from '../process-tree'
import { createNotebookMemorySampler, type NotebookOwnedMemorySample } from './resource-memory'
import {
  NotebookExecutionAdmissionError,
  type NotebookMemoryPolicyPort
} from './execution-admission'
import { createWslExecutionMemoryPolicy } from './memory-policy-wsl'
import type { NotebookSandboxedSpawn } from './process-sandbox'
import {
  NOTEBOOK_NETWORK_APPROVAL_RETRY_MESSAGE,
  NotebookFolderPermissionsChangedError
} from './process-sandbox'
import { ExecutionDeadline } from './execution-deadline'
import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { createServer, type Server, type Socket } from 'node:net'
import { NOTEBOOK_SHELL_DEFAULT_TIMEOUT_MS } from '../../shared/notebook'
import {
  NOTEBOOK_DIAGNOSTIC_RESERVE_BYTES,
  NOTEBOOK_TEXT_LIMIT_BYTES,
  limitUtf8
} from './content-limits'
import type { NotebookShellProcessRequest, NotebookShellResult } from './shell-process-contract'

export type WindowsShellProcessControl = {
  hasLiveProcess: () => boolean
  hasReapedProcessTree: () => boolean
  forceClose: () => Promise<void>
}

type Launch = (
  request: NotebookShellProcessRequest,
  startup: string,
  signal: AbortSignal,
  onProcess: (
    child: ChildProcessWithoutNullStreams,
    windowsProcessControl?: WindowsShellProcessControl
  ) => void,
  controlPipe?: string
) => Promise<{
  memoryProbe?: NotebookSandboxedSpawn['memoryProbe']
  folderPermissionsCurrent?: NotebookSandboxedSpawn['folderPermissionsCurrent']
  completion: Promise<NotebookShellResult>
  beginExecution: (
    request: NotebookShellProcessRequest,
    onNetworkWaitChange: (waiting: boolean) => void
  ) => () => void | Promise<boolean | void>
  retryCleanup?: (requestTermination?: boolean) => Promise<{
    complete: boolean
    failure?: NotebookShellResult['stopFailure']
  }>
  annotateStderr?: (stderr: string, stdout?: string) => string
}>

type Cell = {
  marker: string
  stdout: string
  stderr: string
  buffers: { stdout: string; stderr: string }
  ended: { stdout: boolean; stderr: boolean }
  exitCode?: number
  cwd?: string
  truncated: boolean
  resolve: (result: NotebookShellResult) => void
}

const cancelledResult = (): NotebookShellResult => ({
  stdout: '',
  stderr: 'Shell command was cancelled.',
  exitCode: null,
  cancelled: true
})

// The process owner receives one lifetime signal across all cells in this interpreter.
export class ShellCellTimeout extends Error {
  constructor(timeoutMs: number) {
    super(`Shell command timed out after ${timeoutMs}ms; interpreter state was reset.`)
  }
}

// One real interpreter per Notebook lane. Transport state lives only in memory; requests are
// serialized and never replayed. The existing process adapter still owns native tree cleanup.
export class ShellCellSession {
  lastUsedAt = Date.now()
  startedAt = Date.now()
  private lastCell?: NotebookCellPreview
  private lastPid?: number
  private lastProcessIdentity?: ChildProcessWithoutNullStreams
  private launchIdentity?: object
  private windowsProcessControl?: WindowsShellProcessControl
  private cleanupInProgress = false
  private cleanupAttemptFailed = false

  get monitoredProcess():
    | {
        identity: object
        lastCell?: NotebookCellPreview
        pid?: number
        status: import('../../shared/notebook-process-monitor').NotebookProcessStatus
        stopFailure?: NotebookShellResult['stopFailure']
      }
    | undefined {
    const failed =
      this.cleanupAttemptFailed ||
      this.processResult?.ownedTreeReaped === false ||
      this.processResult?.errorCode === 'shell-cleanup-incomplete'
    const identity = this.lastProcessIdentity ?? this.launchIdentity
    if ((!this.isLive && !failed && !this.cleanupInProgress) || !identity) return undefined
    return {
      identity,
      lastCell: this.lastCell,
      pid: this.child?.pid ?? this.lastPid,
      ...(this.processResult?.stopFailure ? { stopFailure: this.processResult.stopFailure } : {}),
      status: this.cleanupInProgress
        ? 'cleaning'
        : failed
          ? 'cleanup-failed'
          : this.cell
            ? 'running'
            : 'idle'
    }
  }

  get activeWorkIdentity(): object | undefined {
    return this.cell
  }

  get resourcePhase(): 'starting' | 'running' | 'idle' | 'cleanup-pending' {
    if (
      this.closed ||
      this.processResult?.ownedTreeReaped === false ||
      this.processResult?.errorCode === 'shell-cleanup-incomplete'
    )
      return 'cleanup-pending'
    if (!this.child) return 'starting'
    return this.cell ? 'running' : 'idle'
  }

  get isLive(): boolean {
    return Boolean(this.child && !this.closed && !this.processResult)
  }
  private tail: Promise<unknown> = Promise.resolve()
  private child?: ChildProcessWithoutNullStreams
  sampleMemory?: (signal: AbortSignal) => Promise<NotebookOwnedMemorySample>
  private controlServer?: Server
  private controlSocket?: Socket
  private completion?: Promise<NotebookShellResult>
  private processResult?: NotebookShellResult
  private launchedProcess = false
  private cleanupVerified = false
  private retryCleanup?: Awaited<ReturnType<Launch>>['retryCleanup']
  private executionPolicy?: { scope: string; policy: NotebookMemoryPolicyPort }
  executionMemoryPolicy(scope: string): NotebookMemoryPolicyPort | undefined {
    return this.executionPolicy?.scope === scope ? this.executionPolicy.policy : undefined
  }
  private lifetime = new AbortController()
  private beginExecution?: Awaited<ReturnType<Launch>>['beginExecution']
  private annotateStderr?: Awaited<ReturnType<Launch>>['annotateStderr']
  private cell?: Cell
  private closed = false
  private cwd?: string
  private launchContext?: string
  private folderPermissionsCurrent?: NotebookSandboxedSpawn['folderPermissionsCurrent']
  private bootstrapReady?: { promise: Promise<void>; resolve(): void }
  private bootstrapBuffer = ''
  private readonly protocolName = `__os_cell_${randomUUID().replaceAll('-', '')}`

  constructor(
    readonly identity: NotebookShellProcessRequest,
    private readonly launch: Launch,
    private readonly validate: (request: NotebookShellProcessRequest) => Promise<void>,
    private readonly nativeControl = false,
    private readonly configRoot?: string
  ) {}

  execute(request: NotebookShellProcessRequest): Promise<NotebookShellResult> {
    this.lastUsedAt = Date.now()
    let started = false
    const next = this.tail.then(async () => {
      started = true
      let result = await this.run(request)
      if (result.retryWithCurrentGrants) {
        result = await this.run(request)
        delete result.retryWithCurrentGrants
      }
      const identity = this.monitoredProcess?.identity
      return identity && result.errorCode === 'shell-cleanup-incomplete'
        ? Object.assign(result, { stopIdentity: identity })
        : result
    })
    this.tail = next
      .catch(() => undefined)
      .finally(() => {
        this.lastUsedAt = Date.now()
      })
    if (!request.signal) return next
    return new Promise((resolve, reject) => {
      const abort = (): void => {
        if (!started) resolve(cancelledResult())
      }
      request.signal!.addEventListener('abort', abort, { once: true })
      if (request.signal!.aborted) abort()
      void next
        .then(resolve, reject)
        .finally(() => request.signal!.removeEventListener('abort', abort))
    })
  }

  hasLiveProcess(identity: object | undefined): boolean {
    return (
      this.identity.runtimeBinding?.kind !== 'wsl2-bash' &&
      this.lastProcessIdentity !== undefined &&
      this.lastProcessIdentity === identity &&
      (this.windowsProcessControl?.hasLiveProcess() ??
        hasVerifiedPosixProcessTreeMember(this.lastProcessIdentity))
    )
  }

  async shutdown({
    forceIdentity,
    requestTermination
  }: { forceIdentity?: object; requestTermination?: boolean } = {}): Promise<{
    reaped: boolean
    processesTerminated?: true
  }> {
    this.closed = true
    this.lifetime.abort()
    this.executionPolicy?.policy.dispose?.()
    this.executionPolicy = undefined
    this.cleanupInProgress = true
    try {
      await this.tail
      await this.completion
      if (forceIdentity && this.hasLiveProcess(forceIdentity) && this.lastProcessIdentity) {
        if (this.windowsProcessControl) await this.windowsProcessControl.forceClose()
        else await terminateProcessTree(this.lastProcessIdentity, 'SIGKILL')
      }
      const reaped = await this.verifyCleanup(requestTermination)
      this.cleanupAttemptFailed = !reaped
      return {
        reaped,
        ...(!reaped && this.windowsProcessControl?.hasReapedProcessTree()
          ? { processesTerminated: true }
          : {})
      }
    } catch (error) {
      this.cleanupAttemptFailed = true
      throw error
    } finally {
      this.cleanupInProgress = false
    }
  }

  private async verifyCleanup(requestTermination = false): Promise<boolean> {
    if (
      this.cleanupVerified ||
      (this.processResult?.ownedTreeReaped !== false &&
        this.processResult?.errorCode !== 'shell-cleanup-incomplete')
    )
      return true
    const retry = await this.retryCleanup?.(requestTermination).catch(() => undefined)
    this.cleanupVerified = retry?.complete === true
    if (this.processResult && retry?.failure) this.processResult.stopFailure = retry.failure
    return this.cleanupVerified
  }

  private closeControl(): void {
    this.controlSocket?.destroy()
    this.controlSocket = undefined
    this.controlServer?.close()
    this.controlServer = undefined
  }

  private async openControl(): Promise<{ name: string; connected: Promise<void> }> {
    const name = `OpenScience.Shell.${randomUUID().replaceAll('-', '')}`
    if (this.nativeControl) return { name, connected: Promise.resolve() }
    const lifetime = this.lifetime
    const connected = Promise.withResolvers<void>()
    const server = createServer((socket) => {
      if (lifetime.signal.aborted || this.controlSocket) {
        socket.destroy()
        return
      }
      this.controlSocket = socket
      socket.on('error', () => lifetime.abort())
      // Only the interpreter connects. Stop accepting once its private stream is established.
      server.close()
      connected.resolve()
    })
    this.controlServer = server
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(`\\\\.\\pipe\\${name}`, () => {
        server.removeListener('error', reject)
        server.on('error', () => lifetime.abort())
        resolve()
      })
    })
    return { name, connected: connected.promise }
  }

  private startup(powershell: boolean, pipeName?: string): string {
    const name = this.protocolName
    return powershell
      ? `$${name}_pipe = [IO.Pipes.NamedPipeClientStream]::new('.', '${pipeName}', [IO.Pipes.PipeDirection]::In); $${name}_pipe.Connect(10000); $${name}_reader = [IO.StreamReader]::new($${name}_pipe); try { while ($null -ne ($${name} = $${name}_reader.ReadLine())) { . ([scriptblock]::Create([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($${name})))) } } finally { $${name}_reader.Dispose(); $${name}_pipe.Dispose() }`
      : `${this.identity.runtimeBinding?.kind === 'wsl2-bash' ? `printf '\\000${name}_ready\\000'; ` : ''}while IFS= read -r ${name}; do eval "$${name}"; done`
  }

  private frame(command: string, marker: string, powershell: boolean): string {
    const name = this.protocolName
    if (powershell) {
      const encoded = Buffer.from(command, 'utf8').toString('base64')
      const source = `([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${encoded}')))`
      const block = compilePowerShellCommand(command, source, this.identity.runtimeBinding)
      const code = `$global:LASTEXITCODE = 0; $${name}_status = 0; try { . (${block}) | Out-Default; if (-not $?) { $${name}_status = 1 }; if ($global:LASTEXITCODE -ne 0) { $${name}_status = $global:LASTEXITCODE } } catch { [Console]::Error.WriteLine($_.ToString()); $${name}_status = 1 }; [Console]::Out.Write(([string][char]0) + '${marker}:' + $${name}_status + ':' + (Get-Location).ProviderPath + [char]0); [Console]::Error.Write(([string][char]0) + '${marker}' + [char]0)`
      return Buffer.from(code, 'utf8').toString('base64') + '\n'
    }
    // Octal bytes keep a multiline request on one protocol line without eval escaping or an
    // external decoder. Redirect user stdin so read/cat cannot consume the next cell's frame.
    const encoded = Array.from(Buffer.from(command))
      .map((byte) => '\\' + byte.toString(8).padStart(3, '0'))
      .join('')
    return `eval "$(printf '%b' '${encoded}')" </dev/null; ${name}_status=$?; printf '\\000${marker}:%s:%s\\000' "$${name}_status" "$PWD"; printf '\\000${marker}\\000' >&2\n`
  }

  private accept(stream: 'stdout' | 'stderr', chunk: string): void {
    if (stream === 'stdout' && this.bootstrapReady) {
      this.bootstrapBuffer += chunk
      const marker = `\0${this.protocolName}_ready\0`
      const index = this.bootstrapBuffer.indexOf(marker)
      if (index < 0) {
        if (this.bootstrapBuffer.length > 4096) this.lifetime.abort()
        return
      }
      chunk = this.bootstrapBuffer.slice(index + marker.length)
      this.bootstrapBuffer = ''
      this.bootstrapReady.resolve()
      this.bootstrapReady = undefined
    }
    const cell = this.cell
    if (!cell || cell.ended[stream]) return
    const prefix = `\0${cell.marker}${stream === 'stdout' ? ':' : '\0'}`
    let buffer = cell.buffers[stream] + chunk
    const index = buffer.indexOf(prefix)
    const append = (value: string): void => {
      const budget =
        stream === 'stdout'
          ? NOTEBOOK_TEXT_LIMIT_BYTES - NOTEBOOK_DIAGNOSTIC_RESERVE_BYTES
          : NOTEBOOK_DIAGNOSTIC_RESERVE_BYTES - 512
      const limited = limitUtf8(value, Math.max(0, budget - Buffer.byteLength(cell[stream])))
      cell[stream] += limited.text
      cell.truncated ||= limited.truncated
    }
    if (index < 0) {
      let safe = Math.max(0, buffer.length - prefix.length)
      if (safe > 0 && /[\uD800-\uDBFF]/u.test(buffer[safe - 1])) safe--
      append(buffer.slice(0, safe))
      cell.buffers[stream] = buffer.slice(safe)
      return
    }
    append(buffer.slice(0, index))
    buffer = buffer.slice(index)
    if (stream === 'stdout') {
      const end = buffer.indexOf('\0', prefix.length)
      if (end < 0) {
        cell.buffers[stream] = buffer
        return
      }
      const body = buffer.slice(prefix.length, end)
      const separator = body.indexOf(':')
      const code = Number(body.slice(0, separator))
      if (separator < 0 || !Number.isInteger(code)) return
      cell.exitCode = code
      cell.cwd = body.slice(separator + 1)
    }
    cell.buffers[stream] = ''
    cell.ended[stream] = true
    // Once termination starts, only the process owner's cleanup result can settle the cell.
    if (cell.ended.stdout && cell.ended.stderr && !this.lifetime.signal.aborted)
      cell.resolve({
        stdout: cell.stdout,
        stderr: cell.stderr,
        exitCode: cell.exitCode ?? null,
        cwd: cell.cwd,
        ...(cell.truncated ? { truncated: true } : {})
      })
  }

  private async run(request: NotebookShellProcessRequest): Promise<NotebookShellResult> {
    if (!(await this.verifyCleanup()))
      return {
        stdout: '',
        stderr:
          'SHELL_CLEANUP_INCOMPLETE: Shell command did not start because previous shell cleanup is incomplete.',
        exitCode: null,
        kernelDispatched: false,
        executionStarted: false,
        ownedTreeReaped: false,
        errorCode: 'shell-cleanup-incomplete',
        stopFailure: this.processResult?.stopFailure,
        recovery: { execution: 'not-started', retryAfter: 'cleanup-verified' }
      }
    if (this.closed || request.signal?.aborted) return cancelledResult()
    const hostAdmission = request.executionAdmission
    if (this.executionPolicy && request.executionAdmission?.withExecutionDomain)
      request = {
        ...request,
        executionAdmission: request.executionAdmission.withExecutionDomain(
          this.executionPolicy.policy,
          this.executionPolicy.scope
        )
      }
    try {
      await request.executionAdmission?.prepare('dispatch')
      request.executionAdmission?.assertCurrent('dispatch')
    } catch (error) {
      if (request.signal?.aborted) return cancelledResult()
      if (!(error instanceof NotebookExecutionAdmissionError)) throw error
      return {
        stdout: '',
        stderr: error.message,
        exitCode: 1,
        kernelDispatched: false,
        executionStarted: false,
        recovery: error.recovery
      }
    }
    const context = (includeGrants: boolean): string =>
      JSON.stringify([
        request.cwd,
        request.handoffDir,
        request.runtimeRoot,
        request.notebookSessionRoot,
        request.inputRoot,
        request.protectedDirs,
        request.environment,
        includeGrants ? request.grantedRoots : undefined
      ])
    const reset =
      this.child &&
      (this.launchContext !== context(!this.folderPermissionsCurrent) ||
        this.folderPermissionsCurrent?.() === false)
    if (reset) {
      this.lifetime.abort()
      await this.completion
      if (!(await this.verifyCleanup())) return this.processResult!
      request = { ...request, executionAdmission: hostAdmission }
    }
    request = { ...request, cwd: this.cwd ?? request.cwd }
    try {
      await this.validate(request)
    } catch (error) {
      if (request.signal?.aborted) return cancelledResult()
      return {
        stdout: '',
        stderr: error instanceof Error ? error.message : String(error),
        exitCode: 1
      }
    }
    if (this.closed || request.signal?.aborted) return cancelledResult()
    const powershell = request.runtimeBinding?.kind === 'powershell'
    let endExecution: (() => void | Promise<boolean | void>) | undefined
    let timer: ExecutionDeadline | undefined
    let connectionTimer: ReturnType<typeof setTimeout> | undefined
    let waitingForNetwork = false
    let dispatchAttempted = false
    if (!this.child) this.lifetime = new AbortController()
    const abort = (): void => {
      this.lifetime.abort()
    }
    request.signal?.addEventListener('abort', abort, { once: true })
    const result = new Promise<NotebookShellResult>((resolve) => {
      this.cell = {
        marker: randomUUID(),
        stdout: '',
        stderr: '',
        buffers: { stdout: '', stderr: '' },
        ended: { stdout: false, stderr: false },
        truncated: false,
        resolve
      }
    })
    try {
      if (!this.child) {
        this.processResult = undefined
        this.launchedProcess = false
        this.cleanupVerified = false
        this.lastProcessIdentity = undefined
        this.lastPid = undefined
        this.launchIdentity = {}
        const control = powershell ? await this.openControl() : undefined
        const ready = Promise.withResolvers<void>()
        const bootstrap =
          this.identity.runtimeBinding?.kind === 'wsl2-bash'
            ? Promise.withResolvers<void>()
            : undefined
        this.bootstrapReady = bootstrap
        this.bootstrapBuffer = ''
        const launched = await this.launch(
          request,
          this.startup(powershell, control?.name),
          this.lifetime.signal,
          (child, windowsProcessControl) => {
            this.launchedProcess = true
            this.child = child
            if (this.identity.runtimeBinding?.kind !== 'wsl2-bash')
              this.sampleMemory = createNotebookMemorySampler(child)
            this.lastPid = child.pid
            this.lastProcessIdentity = child
            this.windowsProcessControl = windowsProcessControl
            this.lastCell = undefined
            this.startedAt = Date.now()
            child.stdout.on('data', (chunk: string) => this.accept('stdout', chunk))
            child.stderr.on('data', (chunk: string) => this.accept('stderr', chunk))
            child.stdin.on('error', () => this.lifetime.abort())
            // Both Console.ReadLine and native descendants see EOF, never protocol frames.
            if (powershell && !this.nativeControl) child.stdin.end()
            ready.resolve()
          },
          this.nativeControl ? control?.name : undefined
        )
        this.beginExecution = launched.beginExecution
        this.folderPermissionsCurrent = launched.folderPermissionsCurrent
        this.launchContext = context(!this.folderPermissionsCurrent)
        this.annotateStderr = launched.annotateStderr
        this.retryCleanup = launched.retryCleanup
        this.completion = launched.completion.then((exit) => {
          this.executionPolicy?.policy.dispose?.()
          this.executionPolicy = undefined
          this.closeControl()
          this.child = undefined
          this.cwd = undefined
          this.processResult = exit
          const cell = this.cell
          if (cell)
            cell.resolve({
              ...exit,
              ...(exit.ownedTreeReaped === false ? { ownedTreeReaped: false } : {}),
              stdout: cell.stdout + cell.buffers.stdout,
              stderr:
                cell.stderr +
                cell.buffers.stderr +
                exit.stderr +
                (this.launchedProcess && !(this.lifetime.signal.reason instanceof ShellCellTimeout)
                  ? '\nShell interpreter exited; interpreter state was reset.'
                  : ''),
              ...(cell.truncated ? { truncated: true } : {})
            })
          ready.resolve()
          return exit
        })
        this.executionPolicy?.policy.dispose?.()
        this.executionPolicy = undefined
        if (this.identity.runtimeBinding?.kind === 'wsl2-bash') {
          connectionTimer = setTimeout(() => this.lifetime.abort(), 5_000)
          await Promise.race([bootstrap!.promise, this.completion])
          clearTimeout(connectionTimer)
          if (!this.child) return await result
          const probe = launched.memoryProbe
          if (!probe || !hostAdmission?.withExecutionDomain) {
            this.lifetime.abort()
            await this.completion
            throw new NotebookExecutionAdmissionError(
              'NOTEBOOK_MEMORY_UNAVAILABLE',
              'The original WSL execution has no trusted memory sampling capability.'
            )
          }
          const policy = await createWslExecutionMemoryPolicy(probe, this.configRoot)
          this.executionPolicy = { scope: probe.executionScope, policy }
          request = {
            ...request,
            executionAdmission: hostAdmission!.withExecutionDomain!(policy, probe.executionScope)
          }
        }
        await ready.promise
        if (control && this.child) {
          connectionTimer = setTimeout(() => this.lifetime.abort(), 10_000)
          await Promise.race([control.connected, this.completion])
          clearTimeout(connectionTimer)
        }
      }
      if (!this.child) return await result
      endExecution = this.beginExecution?.(request, (waiting) => {
        waitingForNetwork = waiting
        timer?.setPaused(waiting)
      })
      if (this.closed || request.signal?.aborted) abort()
      if (!this.lifetime.signal.aborted) {
        await request.executionAdmission?.prepare('dispatch')
        request.signal?.throwIfAborted()
        const timeoutMs = request.timeoutMs ?? NOTEBOOK_SHELL_DEFAULT_TIMEOUT_MS
        timer = new ExecutionDeadline(timeoutMs, () => {
          this.lifetime.abort(new ShellCellTimeout(timeoutMs))
        })
        timer.setPaused(waitingForNetwork)
        const input = powershell && !this.nativeControl ? this.controlSocket! : this.child.stdin
        const frame = this.frame(request.command, this.cell!.marker, powershell)
        request.signal?.throwIfAborted()
        request.executionAdmission?.assertCurrent('dispatch')
        if (this.folderPermissionsCurrent?.() === false)
          throw new NotebookFolderPermissionsChangedError()
        dispatchAttempted = true
        input.write(frame)
        this.lastCell = createNotebookCellPreview(request.command)
      }
      const completed = await result
      timer?.cancel()
      const retryRequired = await endExecution?.()
      endExecution = undefined
      completed.stderr =
        this.annotateStderr?.(completed.stderr, completed.stdout) ?? completed.stderr
      if (
        (request.signal?.aborted || this.closed) &&
        !(this.lifetime.signal.reason instanceof ShellCellTimeout)
      ) {
        // Cancellation can arrive after both output markers, while an approval is settling.
        const stopped = await this.completion
        if (stopped?.errorCode && !completed.errorCode)
          return {
            ...stopped,
            stdout: completed.stdout,
            stderr: [completed.stderr, stopped.stderr].filter(Boolean).join('\n'),
            cancelled: true,
            exitCode: null
          }
        return { ...completed, cancelled: true, exitCode: null }
      }
      if (retryRequired && !completed.stderr.includes('NETWORK_APPROVAL_RETRY_REQUIRED'))
        completed.stderr += `\n${NOTEBOOK_NETWORK_APPROVAL_RETRY_MESSAGE}`
      if (completed.cwd) this.cwd = completed.cwd
      if (reset)
        completed.stderr =
          'Shell launch context changed; interpreter state was reset.\n' + completed.stderr
      return { ...completed, cwdBefore: request.cwd }
    } catch (error) {
      // A trusted refusal happens before stdin.write. Preserve the persistent namespace.
      if (error instanceof NotebookExecutionAdmissionError) {
        if (
          this.processResult?.ownedTreeReaped === false ||
          this.processResult?.errorCode === 'shell-cleanup-incomplete'
        )
          return this.processResult
        return {
          stdout: '',
          stderr: error.message,
          exitCode: 1,
          kernelDispatched: false,
          executionStarted: false,
          recovery: error.recovery
        }
      }
      this.lifetime.abort()
      await this.completion
      this.closeControl()
      if (
        this.processResult?.ownedTreeReaped === false ||
        this.processResult?.errorCode === 'shell-cleanup-incomplete'
      )
        return this.processResult
      return {
        stdout: '',
        stderr: error instanceof Error ? error.message : String(error),
        exitCode: null,
        ...(!dispatchAttempted && error instanceof NotebookFolderPermissionsChangedError
          ? { retryWithCurrentGrants: true, kernelDispatched: false, executionStarted: false }
          : {}),
        ...(request.signal?.aborted ? { cancelled: true } : {})
      }
    } finally {
      timer?.cancel()
      clearTimeout(connectionTimer)
      try {
        await endExecution?.()
      } finally {
        request.signal?.removeEventListener('abort', abort)
      }
      this.cell = undefined
    }
  }
}
