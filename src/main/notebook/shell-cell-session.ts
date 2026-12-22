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
import {
  hasIncompleteShellCleanup,
  type NotebookShellProcessRequest,
  type NotebookShellResult
} from './shell-process-contract'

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
    fileCleanupDetached?: true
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
  receipt?: NotebookShellResult
  dispatchAttempted: boolean
}

const cancelledResult = (): NotebookShellResult => ({
  stdout: '',
  stderr: 'Shell command was cancelled.',
  exitCode: null,
  cancelled: true,
  shellCommandState: 'not-submitted',
  executionStarted: false
})

const admissionRefusedResult = (error: NotebookExecutionAdmissionError): NotebookShellResult => ({
  stdout: '',
  stderr: error.message,
  exitCode: null,
  kernelDispatched: false,
  executionStarted: false,
  shellCommandState: 'not-submitted',
  recovery: error.recovery
})

const incompleteCleanupEvidence = (
  result: NotebookShellResult | undefined
):
  | Pick<NotebookShellResult, 'ownedTreeReaped' | 'stopFailure' | 'temporaryCleanupId'>
  | undefined =>
  hasIncompleteShellCleanup(result) && result
    ? {
        ownedTreeReaped: false,
        stopFailure: result.stopFailure,
        temporaryCleanupId: result.temporaryCleanupId
      }
    : undefined

// The process owner receives one lifetime signal across all cells in this interpreter.
export class ShellCellTimeout extends Error {
  constructor(timeoutMs: number) {
    super(`Shell command timed out after ${timeoutMs}ms.`)
  }
}

export class ShellCellTransportError extends Error {}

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
    const failed = this.cleanupAttemptFailed || hasIncompleteShellCleanup(this.processResult)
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
    if (this.closed || hasIncompleteShellCleanup(this.processResult)) return 'cleanup-pending'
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
    private readonly configRoot?: string,
    private readonly onFileCleanupDetached?: () => void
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
      return identity && hasIncompleteShellCleanup(result)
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
      this.processResult?.fileCleanupDetached ||
      !hasIncompleteShellCleanup(this.processResult)
    )
      return true
    const retry = await this.retryCleanup?.(requestTermination).catch(() => undefined)
    if (retry?.fileCleanupDetached) this.retireAfterFileHandoff()
    this.cleanupVerified = retry?.complete === true || retry?.fileCleanupDetached === true
    if (this.processResult && retry?.failure) this.processResult.stopFailure = retry.failure
    return this.cleanupVerified
  }

  private retireAfterFileHandoff(): void {
    this.closed = true
    this.retryCleanup = undefined
    this.sampleMemory = undefined
    this.onFileCleanupDetached?.()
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
      socket.on('error', (error) => lifetime.abort(new ShellCellTransportError(error.message)))
      // Only the interpreter connects. Stop accepting once its private stream is established.
      server.close()
      connected.resolve()
    })
    this.controlServer = server
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(`\\\\.\\pipe\\${name}`, () => {
        server.removeListener('error', reject)
        server.on('error', (error) => lifetime.abort(new ShellCellTransportError(error.message)))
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
        if (this.bootstrapBuffer.length > 4096)
          this.lifetime.abort(new ShellCellTransportError('Shell readiness marker was missing.'))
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
    if (index < 0) {
      let safe = Math.max(0, buffer.length - prefix.length)
      if (safe > 0 && /[\uD800-\uDBFF]/u.test(buffer[safe - 1])) safe--
      this.appendOutput(cell, stream, buffer.slice(0, safe))
      cell.buffers[stream] = buffer.slice(safe)
      return
    }
    this.appendOutput(cell, stream, buffer.slice(0, index))
    buffer = buffer.slice(index)
    if (stream === 'stdout') {
      const end = buffer.indexOf('\0', prefix.length)
      if (end < 0) {
        cell.buffers[stream] = buffer
        return
      }
      const body = buffer.slice(prefix.length, end)
      const separator = body.indexOf(':')
      const codeText = body.slice(0, separator)
      const code = Number(codeText)
      if (separator < 0 || !/^-?\d+$/u.test(codeText) || !Number.isSafeInteger(code)) return
      cell.exitCode = code
      cell.cwd = body.slice(separator + 1)
    }
    cell.buffers[stream] = ''
    cell.ended[stream] = true
    if (
      cell.dispatchAttempted &&
      cell.ended.stdout &&
      cell.ended.stderr &&
      !this.lifetime.signal.aborted
    ) {
      cell.receipt = {
        stdout: cell.stdout,
        stderr: cell.stderr,
        exitCode: cell.exitCode!,
        cwd: cell.cwd,
        shellCommandState: 'receipt-complete',
        ...(cell.truncated ? { truncated: true } : {})
      }
      cell.resolve(cell.receipt)
    }
  }

  private appendOutput(cell: Cell, stream: 'stdout' | 'stderr', value: string): void {
    const budget =
      stream === 'stdout'
        ? NOTEBOOK_TEXT_LIMIT_BYTES - NOTEBOOK_DIAGNOSTIC_RESERVE_BYTES
        : NOTEBOOK_DIAGNOSTIC_RESERVE_BYTES - 512
    const limited = limitUtf8(value, Math.max(0, budget - Buffer.byteLength(cell[stream])))
    cell[stream] += limited.text
    cell.truncated ||= limited.truncated
  }

  private flushOutput(cell: Cell, stream: 'stdout' | 'stderr'): void {
    const buffer = cell.buffers[stream]
    const prefix = `\0${cell.marker}${stream === 'stdout' ? ':' : '\0'}`
    const start = buffer.lastIndexOf('\0')
    // A partial protocol marker can be buffered when the interpreter exits.
    const tail = start < 0 ? '' : buffer.slice(start)
    const output =
      tail.length > 0 && (prefix.startsWith(tail) || tail.startsWith(prefix))
        ? buffer.slice(0, start)
        : buffer
    this.appendOutput(cell, stream, output)
  }

  private async run(request: NotebookShellProcessRequest): Promise<NotebookShellResult> {
    const cleanupBlocked = (): NotebookShellResult => ({
      stdout: '',
      stderr:
        'SHELL_CLEANUP_INCOMPLETE: The command did not start because cleanup of this Shell is pending.',
      exitCode: null,
      shellCommandState: 'not-submitted',
      kernelDispatched: false,
      executionStarted: false,
      ownedTreeReaped: false,
      errorCode: 'shell-cleanup-incomplete',
      ...(this.closed || request.signal?.aborted ? cancelledResult() : {}),
      stopFailure: this.processResult?.stopFailure,
      temporaryCleanupId: this.processResult?.temporaryCleanupId
    })
    if (request.signal?.aborted) return cancelledResult()
    if (!(await this.verifyCleanup())) return cleanupBlocked()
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
      return admissionRefusedResult(error)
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
      if (!(await this.verifyCleanup())) return cleanupBlocked()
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
        exitCode: null,
        shellCommandState: 'not-submitted',
        executionStarted: false
      }
    }
    if (this.closed || request.signal?.aborted) return cancelledResult()
    const powershell = request.runtimeBinding?.kind === 'powershell'
    let endExecution: (() => void | Promise<boolean | void>) | undefined
    let timer: ExecutionDeadline | undefined
    let connectionTimer: ReturnType<typeof setTimeout> | undefined
    let waitingForNetwork = false
    if (!this.child) this.lifetime = new AbortController()
    const lifetime = this.lifetime
    const abort = (): void => {
      lifetime.abort()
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
        dispatchAttempted: false,
        resolve: (completed) => {
          timer?.cancel()
          resolve(completed)
        }
      }
    })
    const cell = this.cell!
    try {
      if (!this.child) {
        this.processResult = undefined
        this.completion = undefined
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
            this.child = child
            if (this.identity.runtimeBinding?.kind !== 'wsl2-bash')
              this.sampleMemory = createNotebookMemorySampler(child)
            this.lastPid = child.pid
            this.lastProcessIdentity = child
            this.windowsProcessControl = windowsProcessControl
            this.lastCell = undefined
            this.startedAt = Date.now()
            child.stdout.on('data', (chunk: string) => {
              if (this.child === child) this.accept('stdout', chunk)
            })
            child.stderr.on('data', (chunk: string) => {
              if (this.child === child) this.accept('stderr', chunk)
            })
            child.stdin.on('error', (error) =>
              lifetime.abort(new ShellCellTransportError(error.message))
            )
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
          if (exit.fileCleanupDetached) this.retireAfterFileHandoff()
          const cell = this.cell
          if (cell && !cell.receipt) {
            const { dispatchAttempted } = cell
            this.flushOutput(cell, 'stdout')
            this.flushOutput(cell, 'stderr')
            const diagnostic =
              exit.stderr ||
              (dispatchAttempted
                ? 'Shell interpreter exited before the command receipt was complete.'
                : 'Shell interpreter exited before the command was submitted.')
            cell.resolve({
              ...exit,
              recovery: exit.recovery?.execution === 'not-started' ? exit.recovery : undefined,
              exitCode: null,
              shellCommandState: dispatchAttempted ? 'receipt-missing' : 'not-submitted',
              ...(dispatchAttempted ? {} : { executionStarted: false }),
              stdout: cell.stdout,
              stderr: [cell.stderr, diagnostic].filter(Boolean).join('\n'),
              ...(cell.truncated ? { truncated: true } : {})
            })
          }
          ready.resolve()
          return exit
        })
        this.executionPolicy?.policy.dispose?.()
        this.executionPolicy = undefined
        if (this.identity.runtimeBinding?.kind === 'wsl2-bash') {
          connectionTimer = setTimeout(
            () => this.lifetime.abort(new ShellCellTransportError('Shell readiness timed out.')),
            5_000
          )
          await Promise.race([bootstrap!.promise, this.completion])
          clearTimeout(connectionTimer)
          if (!this.child) return await result
          const probe = launched.memoryProbe
          if (!probe || !hostAdmission?.withExecutionDomain) {
            if (lifetime.signal.aborted) return await result
            const error = new NotebookExecutionAdmissionError(
              'NOTEBOOK_MEMORY_UNAVAILABLE',
              'The original WSL execution has no trusted memory sampling capability.'
            )
            lifetime.abort(new ShellCellTransportError(error.message))
            const cleanup = await this.completion
            return {
              ...(this.closed || request.signal?.aborted
                ? cancelledResult()
                : admissionRefusedResult(error)),
              ...incompleteCleanupEvidence(cleanup)
            }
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
          connectionTimer = setTimeout(
            () =>
              this.lifetime.abort(
                new ShellCellTransportError('Shell control pipe did not connect.')
              ),
            10_000
          )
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
        if (!this.lifetime.signal.aborted && this.child) {
          const frame = this.frame(request.command, cell.marker, powershell)
          request.executionAdmission?.assertCurrent('dispatch')
          if (this.folderPermissionsCurrent?.() === false)
            throw new NotebookFolderPermissionsChangedError()
          const input = powershell && !this.nativeControl ? this.controlSocket : this.child.stdin
          if (!this.closed && !this.lifetime.signal.aborted && input?.writable) {
            const timeoutMs = request.timeoutMs ?? NOTEBOOK_SHELL_DEFAULT_TIMEOUT_MS
            timer = new ExecutionDeadline(timeoutMs, () => {
              this.lifetime.abort(new ShellCellTimeout(timeoutMs))
            })
            timer.setPaused(waitingForNetwork)
            cell.dispatchAttempted = true
            input.write(frame)
            this.lastCell = createNotebookCellPreview(request.command)
          } else if (!this.lifetime.signal.aborted) {
            throw new Error('Shell command channel closed before write.')
          }
        }
      }
      const completed = await result
      const end = endExecution
      endExecution = undefined
      const retryRequired = await end?.()
      completed.stderr =
        this.annotateStderr?.(completed.stderr, completed.stdout) ?? completed.stderr
      // A stop after receipt can add cleanup evidence while approvals settle.
      const cleanup = this.lifetime.signal.aborted ? await this.completion : this.processResult
      if (retryRequired && !completed.stderr.includes('NETWORK_APPROVAL_RETRY_REQUIRED'))
        completed.stderr += `\n${NOTEBOOK_NETWORK_APPROVAL_RETRY_MESSAGE}`
      if (completed.cwd && this.isLive) this.cwd = completed.cwd
      if (reset && completed.shellCommandState === 'receipt-complete')
        completed.stderr =
          'Shell launch context changed; command ran in a fresh interpreter.\n' + completed.stderr
      return { ...completed, ...incompleteCleanupEvidence(cleanup), cwdBefore: request.cwd }
    } catch (error) {
      // A trusted refusal happens before stdin.write. Preserve the persistent namespace.
      if (!cell.dispatchAttempted && error instanceof NotebookExecutionAdmissionError) {
        if (this.lifetime.signal.aborted || this.processResult) return await result
        return admissionRefusedResult(error)
      }
      const stopped = this.lifetime.signal.aborted || this.processResult !== undefined
      const diagnostic = error instanceof Error ? error.message : String(error)
      this.lifetime.abort(new ShellCellTransportError(diagnostic))
      const cleanup = await this.completion
      this.closeControl()
      if (cell.receipt)
        return { ...cell.receipt, ...incompleteCleanupEvidence(cleanup), cwdBefore: request.cwd }
      if (cleanup && (stopped || cell.dispatchAttempted)) return await result
      return {
        stdout: '',
        stderr: diagnostic,
        exitCode: null,
        shellCommandState: 'not-submitted',
        executionStarted: false,
        ...incompleteCleanupEvidence(cleanup),
        ...(!hasIncompleteShellCleanup(cleanup) &&
        error instanceof NotebookFolderPermissionsChangedError
          ? { retryWithCurrentGrants: true, kernelDispatched: false }
          : {})
      }
    } finally {
      timer?.cancel()
      clearTimeout(connectionTimer)
      try {
        await endExecution?.()
      } finally {
        request.signal?.removeEventListener('abort', abort)
        this.cell = undefined
      }
    }
  }
}
