import { randomUUID } from 'node:crypto'

import {
  NotebookNetworkRuntime,
  installWindows,
  setWindowsRuntimeAccess,
  getWindowsRuntimeAccess,
  isWindowsProtectionConfigured,
  preflightWindowsFilesystem,
  restrictWindowsFolderWrites,
  removeWindows,
  statusForPlatform,
  type SandboxDependencyCheck,
  type WindowsAclPreflightRequest,
  type WindowsAclPreflightResult,
  type WindowsShell,
  type WindowsRuntimeVerification
} from '../runtime/src/index.js'

import { createRuntimeConfig, normalizePolicy } from './config.js'
import type {
  NotebookNetworkParentProxy,
  NotebookNetworkPolicy,
  NotebookNetworkSandboxOptions,
  NotebookNetworkSandboxStatus,
  NotebookSandboxCleanupResult,
  NotebookSandboxProcessOutcome,
  NotebookSandboxProcessState,
  NotebookSandboxCommand,
  NotebookSandboxedProcess,
  NotebookSandboxTarget
} from './types.js'

let activeOwnerToken: symbol | undefined

class NotebookSandboxPreparationError extends Error {
  // Certifies only this request: other commands may still own unresolved cleanup debt.
  readonly cleanupComplete = true

  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause })
    this.name = 'NotebookSandboxPreparationError'
  }
}

class NotebookSandboxPreparationCleanupError extends Error {
  constructor(
    cause: unknown,
    readonly retryCleanup: () => Promise<NotebookSandboxCleanupResult>
  ) {
    super('SHELL_CLEANUP_INCOMPLETE: Shell preparation cleanup could not be verified.', { cause })
    this.name = 'NotebookSandboxPreparationCleanupError'
  }
}

type ActiveCommand = {
  target: NotebookSandboxTarget
  windowsProcessKind?: NotebookSandboxCommand['windowsProcessKind']
  kernelEpochId?: string
  onNetworkAccessRequest: NotebookSandboxCommand['onNetworkAccessRequest']
  controller: AbortController
  preparation: Promise<void>
  prepared: boolean
  cleanupTask?: Promise<NotebookSandboxCleanupResult>
  detachSignal?: () => void
  cleanupRequest?: Readonly<{
    reason: 'exit' | 'cancel' | 'timeout' | 'spawn-failed'
    processOutcome: NotebookSandboxProcessOutcome
  }>
}

const normalizedTarget = (target: NotebookSandboxTarget | undefined): NotebookSandboxTarget =>
  target?.kind === 'wsl2'
    ? {
        kind: 'wsl2',
        profileId: target.profileId,
        distro: target.distro,
        user: target.user
      }
    : { kind: 'native' }

const sharesCleanupDomain = (
  left: NotebookSandboxTarget,
  right: NotebookSandboxTarget
): boolean => {
  if (left.kind !== right.kind) return false
  if (left.kind === 'native' || right.kind === 'native') return true
  return left.distro === right.distro && left.user === right.user
}

const cleanupComplete = (result: NotebookSandboxCleanupResult): boolean =>
  result.processesTerminated && result.networkClosed && result.temporaryResourcesRemoved

const processStateForOutcome = (
  outcome: NotebookSandboxProcessOutcome
): NotebookSandboxProcessState =>
  outcome.processState ??
  (outcome.processesTerminated ? 'started-and-reaped' : 'termination-unknown')

const processesTerminatedForOutcome = (outcome: NotebookSandboxProcessOutcome): boolean => {
  const state = processStateForOutcome(outcome)
  return state === 'never-started' || state === 'started-and-reaped'
}

const withProcessState = (
  outcome: Omit<NotebookSandboxProcessOutcome, 'processState'>,
  processState: NotebookSandboxProcessState
): NotebookSandboxProcessOutcome => {
  return { ...outcome, processState, processesTerminated: processState !== 'termination-unknown' }
}

const initializationFailureReason = (
  status: Exclude<NotebookNetworkSandboxStatus, { kind: 'ready' }>
): string => {
  if (status.kind === 'setupRequired') return status.reasons.join('; ')
  if (status.kind === 'unsupported') return `unsupported platform: ${status.platform}`
  return status.message
}

const dependencyStatus = (
  platform: NodeJS.Platform,
  result: SandboxDependencyCheck
): NotebookNetworkSandboxStatus => {
  if (result.errors.length === 0) return { kind: 'ready', warnings: result.warnings }
  if (platform === 'linux' || platform === 'win32') {
    return { kind: 'setupRequired', platform, reasons: result.errors }
  }
  return { kind: 'error', message: result.errors.join('\n') }
}

class NotebookNetworkSandbox {
  readonly #backend = NotebookNetworkRuntime
  readonly #ownerToken = Symbol('NotebookNetworkSandbox owner')
  #options: NotebookNetworkSandboxOptions
  #initialized = false
  #initializing: Promise<void> | undefined
  readonly #activeCommands = new Map<string, ActiveCommand>()

  constructor(options: NotebookNetworkSandboxOptions) {
    this.#options = options
  }

  async status(
    platform: NodeJS.Platform = process.platform
  ): Promise<NotebookNetworkSandboxStatus> {
    if (platform !== 'darwin' && platform !== 'linux' && platform !== 'win32') {
      return { kind: 'unsupported', platform }
    }

    try {
      const config = createRuntimeConfig(this.#options)
      const result =
        platform === 'win32' && process.platform === 'win32' && this.#initialized
          ? await this.#backend.refreshWindowsProtection()
          : await statusForPlatform(platform, config)
      return dependencyStatus(platform, result)
    } catch (error) {
      return { kind: 'error', message: error instanceof Error ? error.message : String(error) }
    }
  }

  async initialize(): Promise<void> {
    if (this.#initialized) return
    if (this.#initializing) return this.#initializing
    if (activeOwnerToken && activeOwnerToken !== this.#ownerToken) {
      throw new Error('Only one Notebook network sandbox owner may be active in a process.')
    }

    activeOwnerToken = this.#ownerToken
    this.#initializing = (async () => {
      const status = await this.status()
      if (status.kind !== 'ready' && process.platform !== 'win32') {
        throw new Error(
          `Notebook network sandbox is not ready: ${initializationFailureReason(status)}`
        )
      }

      await this.#backend.initialize(createRuntimeConfig(this.#options), async (request) => {
        const command = request.commandId ? this.#activeCommands.get(request.commandId) : undefined
        if (!command || command.controller.signal.aborted) return false
        try {
          const allowed = await command.onNetworkAccessRequest({
            host: request.host,
            ...(request.protocol ? { protocol: request.protocol } : {}),
            ...(request.addresses
              ? {
                  addresses: request.addresses,
                  reason: request.reason,
                  policyAllowed: request.policyAllowed
                }
              : {}),
            purpose: request.purpose,
            ...(request.canResume ? { canResume: request.canResume } : {}),
            ...(request.port === undefined ? {} : { port: request.port }),
            signal: command.controller.signal
          })
          return !command.controller.signal.aborted && allowed
        } catch {
          return false
        }
      })
      this.#initialized = true
    })()
    try {
      await this.#initializing
    } catch (error) {
      activeOwnerToken = undefined
      throw error
    } finally {
      this.#initializing = undefined
    }
  }

  async wrap(command: NotebookSandboxCommand): Promise<NotebookSandboxedProcess> {
    let target: NotebookSandboxTarget
    const windowsProcessKind =
      process.platform === 'win32' && command.target?.kind !== 'wsl2'
        ? command.windowsProcessKind
        : undefined
    try {
      if (!this.#initialized) throw new Error('Notebook network sandbox is not initialized.')
      target = normalizedTarget(command.target)
      await this.#reconcilePendingCommands(target, windowsProcessKind)
    } catch (error) {
      // No command has been registered or passed to the runtime. The caller may release this
      // request's unused resources, but the commands blocking admission retain their own debt.
      throw new NotebookSandboxPreparationError(error)
    }
    const commandId = randomUUID()
    const shell = command.shell as string | WindowsShell | undefined
    const controller = new AbortController()
    const abort = (): void => controller.abort(command.signal?.reason)
    if (command.signal?.aborted) abort()
    else command.signal?.addEventListener('abort', abort, { once: true })
    let finishPreparation!: () => void
    const activeCommand: ActiveCommand = {
      target,
      windowsProcessKind,
      kernelEpochId: command.kernelEpochId,
      onNetworkAccessRequest: command.onNetworkAccessRequest,
      controller,
      preparation: new Promise<void>((resolve) => (finishPreparation = resolve)),
      prepared: false,
      ...(command.signal
        ? { detachSignal: () => command.signal?.removeEventListener('abort', abort) }
        : {})
    }
    this.#activeCommands.set(commandId, activeCommand)
    let wrapped: Awaited<ReturnType<typeof NotebookNetworkRuntime.wrap>>
    try {
      wrapped = await this.#backend.wrap({
        target,
        windowsProcessKind,
        command: command.command,
        ...(command.executable ? { executable: command.executable, args: command.args ?? [] } : {}),
        ...(command.electronAsNode ? { electronAsNode: true } : {}),
        commandId,
        ...(shell ? { shell } : {}),
        cwd: command.cwd,
        env: command.env ?? {},
        ...(command.pathEnvironment ? { pathEnvironment: command.pathEnvironment } : {}),
        ...(command.localRpcSocketPath ? { localRpcSocketPath: command.localRpcSocketPath } : {}),
        ...(command.inheritedFileDescriptorCount
          ? { inheritedFileDescriptorCount: command.inheritedFileDescriptorCount }
          : {}),
        ...(command.superviseProcessTree ? { superviseProcessTree: true } : {}),
        ...(command.windowsShellControlPipe
          ? { windowsShellControlPipe: command.windowsShellControlPipe }
          : {}),
        windowsProtectionRequired: command.windowsProtectionRequired,
        windowsRuntimeAccessRequired: command.windowsRuntimeAccessRequired,
        signal: controller.signal,
        filesystem: command.filesystem ?? {
          readOnlyRoots: [command.cwd],
          readWriteRoots: [command.cwd],
          deniedReadRoots: [],
          deniedWriteRoots: []
        }
      })
      activeCommand.prepared = true
    } catch (error) {
      const cleanup = await this.#releaseCommand(
        commandId,
        withProcessState({ processesTerminated: true }, 'never-started'),
        'spawn-failed'
      ).catch(() => undefined)
      if (!cleanup || !cleanupComplete(cleanup)) {
        // Retain the exact command's cleanup ownership even though no process was returned.
        throw new NotebookSandboxPreparationCleanupError(error, () =>
          this.#releaseCommand(
            commandId,
            withProcessState({ processesTerminated: true }, 'never-started'),
            'spawn-failed'
          )
        )
      }
      throw new NotebookSandboxPreparationError(error)
    } finally {
      finishPreparation()
    }
    let cleanupPromise: Promise<NotebookSandboxCleanupResult> | undefined
    const assertOpen = (): void => {
      if (activeCommand.cleanupRequest) {
        throw new Error('Notebook sandbox process is already closed.')
      }
    }
    return {
      argv: wrapped.argv,
      env: wrapped.env,
      ...(wrapped.memoryProbe ? { memoryProbe: wrapped.memoryProbe } : {}),
      ...(wrapped.processTreeProof ? { processTreeProof: wrapped.processTreeProof } : {}),
      ...(wrapped.restrictFolderWrites
        ? { restrictFolderWrites: wrapped.restrictFolderWrites }
        : {}),
      ...(wrapped.confirmProcessTreeTermination
        ? { confirmProcessTreeTermination: wrapped.confirmProcessTreeTermination }
        : {}),
      ...(wrapped.requestProcessTreeTermination
        ? { requestProcessTreeTermination: wrapped.requestProcessTreeTermination }
        : {}),
      ...(wrapped.confirmProcessState ? { confirmProcessState: wrapped.confirmProcessState } : {}),
      ...(wrapped.beginSpawn
        ? {
            beginSpawn: () => {
              assertOpen()
              return wrapped.beginSpawn!()
            }
          }
        : {}),
      annotateStderr: (stderr, stdout) => this.#backend.annotateStderr(commandId, stderr, stdout),
      setExecutionActive: (active) => {
        if (active) assertOpen()
        this.#backend.setCommandExecutionActive(commandId, active)
      },
      resetNetworkConnections: () => this.#backend.resetCommandConnections(commandId),
      cleanup: (reason, processOutcome) => {
        if (cleanupPromise) return cleanupPromise
        cleanupPromise = this.#releaseCommand(commandId, processOutcome, reason).then(
          (result) => {
            if (!cleanupComplete(result)) cleanupPromise = undefined
            return result
          },
          (error) => {
            cleanupPromise = undefined
            throw error
          }
        )
        return cleanupPromise
      }
    }
  }

  updatePolicy(policy: NotebookNetworkPolicy): void {
    this.updateConfiguration({ policy })
  }

  updateConfiguration(
    update: Readonly<{
      policy?: NotebookNetworkPolicy
      parentProxy?: NotebookNetworkParentProxy | null
      trustBundle?: NotebookNetworkSandboxOptions['trustBundle'] | null
    }>
  ): void {
    if (!this.#initialized) throw new Error('Notebook network sandbox is not initialized.')
    let nextOptions: NotebookNetworkSandboxOptions = {
      ...this.#options,
      ...(update.policy ? { policy: normalizePolicy(update.policy) } : {})
    }
    if ('parentProxy' in update) {
      if (update.parentProxy) nextOptions = { ...nextOptions, parentProxy: update.parentProxy }
      else {
        nextOptions = {
          policy: nextOptions.policy,
          resources: nextOptions.resources,
          ...(nextOptions.trustBundle ? { trustBundle: nextOptions.trustBundle } : {})
        }
      }
    }
    if ('trustBundle' in update) {
      if (update.trustBundle) nextOptions = { ...nextOptions, trustBundle: update.trustBundle }
      else {
        nextOptions = {
          policy: nextOptions.policy,
          resources: nextOptions.resources,
          ...(nextOptions.parentProxy ? { parentProxy: nextOptions.parentProxy } : {})
        }
      }
    }
    this.#options = nextOptions
    this.#backend.updateConfig(createRuntimeConfig(nextOptions))
  }

  async installWindows(): Promise<{ cancelled: boolean }> {
    if (process.platform !== 'win32') {
      throw new Error('Windows sandbox installation is only available on Windows.')
    }
    if (this.#initializing) await this.#initializing
    const config = createRuntimeConfig(this.#options)
    const result = await installWindows(config)
    if (!result.cancelled && this.#initialized) await this.#backend.refreshWindowsProtection()
    return { cancelled: result.cancelled === true }
  }

  async restrictWindowsFolderWrites(proofToken: string, path: string): Promise<boolean> {
    if (process.platform !== 'win32') return false
    const config = createRuntimeConfig(this.#options)
    return restrictWindowsFolderWrites(
      config.windowsHostPath,
      config.installationId,
      config.windowsOwnershipRoot,
      proofToken,
      path
    )
  }

  async isWindowsProtectionConfigured(): Promise<boolean> {
    if (process.platform !== 'win32')
      throw new Error('Windows protection is only available on Windows.')
    // Configuration is independent of runtime readiness, including an in-flight fence probe.
    return isWindowsProtectionConfigured(createRuntimeConfig(this.#options))
  }

  /**
   * Read-only protected-mode validation of a granted root. Defaults to `scope: 'tree'`, which is
   * what the grant dialog needs before persisting; the per-command re-check passes
   * `scope: 'target'` so it does not re-walk a large granted folder on every launch.
   */
  async preflightGrantedRoot(
    path: string,
    access: 'ro' | 'rw',
    requestedPath = path,
    options: {
      signal?: AbortSignal
      filesystem?: WindowsAclPreflightRequest['filesystem']
      scope?: WindowsAclPreflightRequest['scope']
    } = {}
  ): Promise<void> {
    options.signal?.throwIfAborted()
    if (process.platform !== 'win32') return
    const config = createRuntimeConfig(this.#options)
    if (!(await isWindowsProtectionConfigured(config))) return
    options.signal?.throwIfAborted()
    const request: WindowsAclPreflightRequest = {
      path,
      access,
      requestedPath,
      scope: options.scope ?? 'tree',
      filesystem: options.filesystem
    }
    const result: WindowsAclPreflightResult = await preflightWindowsFilesystem(
      config,
      request,
      options.signal
    )
    if (result.ok) return
    const failure = result.error
    throw new Error(
      `WINDOWS_ACL_PREFLIGHT_FAILED: code=${failure.code} path=${failure.path} access=${failure.access} stage=${failure.stage}${failure.win32Code === undefined ? '' : ` win32Code=${failure.win32Code}`}: ${failure.message}. ${failure.remediation}`
    )
  }

  async getWindowsRuntimeAccess(
    executable: string
  ): Promise<{ authorized: boolean; registered: boolean }> {
    if (process.platform !== 'win32')
      throw new Error('R runtime access is only available on Windows.')
    if (this.#initializing) await this.#initializing
    return getWindowsRuntimeAccess(createRuntimeConfig(this.#options), executable)
  }

  async setWindowsRuntimeAccess(
    executable: string,
    authorized: boolean,
    verification?: WindowsRuntimeVerification
  ): Promise<{ cancelled: boolean }> {
    if (process.platform !== 'win32')
      throw new Error('R runtime access is only available on Windows.')
    if (this.#initializing) await this.#initializing
    return setWindowsRuntimeAccess(
      createRuntimeConfig(this.#options),
      executable,
      authorized,
      verification
    )
  }

  async removeWindows(): Promise<{ cancelled: boolean }> {
    if (process.platform !== 'win32') {
      throw new Error('Windows sandbox removal is only available on Windows.')
    }
    if (this.#initializing) await this.#initializing
    const result = await removeWindows(createRuntimeConfig(this.#options))
    if (!result.cancelled && this.#initialized) await this.#backend.refreshWindowsProtection()
    return result
  }

  async dispose(): Promise<void> {
    if (this.#initializing) await this.#initializing
    if (!this.#initialized) return
    const preparing = [...this.#activeCommands.values()]
    for (const command of preparing) {
      if (!command.controller.signal.aborted) {
        command.detachSignal?.()
        command.controller.abort(new Error('Notebook process ended.'))
      }
    }
    await Promise.all(preparing.map((command) => command.preparation))
    const results = await Promise.all(
      [...this.#activeCommands.entries()].map(([commandId, command]) =>
        this.#releaseCommand(commandId, { processesTerminated: !command.prepared })
      )
    )
    if (results.some((result) => !cleanupComplete(result))) {
      throw new Error('Notebook network sandbox cleanup was incomplete.')
    }
    try {
      await this.#backend.reset()
      this.#initialized = false
    } finally {
      if (!this.#initialized && activeOwnerToken === this.#ownerToken) activeOwnerToken = undefined
    }
  }

  #releaseCommand(
    commandId: string,
    processOutcome: NotebookSandboxProcessOutcome,
    reason: 'exit' | 'cancel' | 'timeout' | 'spawn-failed' = 'cancel'
  ): Promise<NotebookSandboxCleanupResult> {
    const command = this.#activeCommands.get(commandId)
    if (!command) {
      return Promise.resolve({
        processesTerminated: processesTerminatedForOutcome(processOutcome),
        networkClosed: true,
        temporaryResourcesRemoved: true,
        ...(processOutcome.processState ? { processState: processOutcome.processState } : {})
      })
    }
    if (!command.controller.signal.aborted) {
      command.detachSignal?.()
      command.controller.abort(new Error('Notebook process ended.'))
    }
    if (command.cleanupTask) return command.cleanupTask
    const retry = Boolean(command.cleanupRequest)
    if (
      command.cleanupRequest === undefined ||
      (command.kernelEpochId &&
        processStateForOutcome(command.cleanupRequest.processOutcome) === 'termination-unknown' &&
        processStateForOutcome(processOutcome) === 'started-and-reaped')
    ) {
      command.cleanupRequest = { reason: command.cleanupRequest?.reason ?? reason, processOutcome }
    }
    command.cleanupTask = (async () => {
      const retainedOutcome = command.cleanupRequest!.processOutcome
      if (
        retry &&
        !processesTerminatedForOutcome(retainedOutcome) &&
        retainedOutcome.confirmTermination
      ) {
        // Only the original process owner can supply new evidence. The runtime consumes a snapshot;
        // resource-cleanup layers cannot upgrade an unverified outcome themselves.
        const confirmed = await retainedOutcome.confirmTermination().catch(() => false)
        if (confirmed) {
          command.cleanupRequest = {
            reason: command.cleanupRequest!.reason,
            processOutcome: withProcessState({ processesTerminated: true }, 'started-and-reaped')
          }
        }
      }
      const processOutcome = command.cleanupRequest!.processOutcome
      const result = await this.#backend.cleanupAfterCommand(
        commandId,
        command.cleanupRequest!.reason,
        processOutcome.processState
          ? withProcessState(
              { processesTerminated: processesTerminatedForOutcome(processOutcome) },
              processOutcome.processState
            )
          : { processesTerminated: processesTerminatedForOutcome(processOutcome) }
      )
      if (cleanupComplete(result)) this.#forgetCommand(commandId)
      return result
    })().finally(() => {
      command.cleanupTask = undefined
    })
    return command.cleanupTask
  }

  async #reconcilePendingCommands(
    target: NotebookSandboxTarget,
    windowsProcessKind: NotebookSandboxCommand['windowsProcessKind']
  ): Promise<void> {
    const pending = [...this.#activeCommands.entries()].filter(
      ([, command]) =>
        command.cleanupRequest !== undefined &&
        !(windowsProcessKind === 'kernel' && command.windowsProcessKind === 'shell') &&
        // The original persistent kernel owner retries its own launched process cleanup.
        !(
          command.kernelEpochId &&
          command.prepared &&
          processStateForOutcome(command.cleanupRequest.processOutcome) !== 'never-started'
        ) &&
        sharesCleanupDomain(command.target, target)
    )
    if (pending.length === 0) return
    const results = await Promise.all(
      pending.map(([commandId, command]) =>
        this.#releaseCommand(
          commandId,
          command.cleanupRequest!.processOutcome,
          command.cleanupRequest!.reason
        )
      )
    )
    if (
      results.some(
        (result) => !cleanupComplete(result) && result.admission !== 'independent-command-allowed'
      )
    ) {
      throw new Error('SHELL_CLEANUP_INCOMPLETE: Previous shell cleanup could not be reconciled.')
    }
  }

  #forgetCommand(commandId: string): void {
    const command = this.#activeCommands.get(commandId)
    command?.detachSignal?.()
    this.#activeCommands.delete(commandId)
  }
}

export { NotebookNetworkSandbox, NotebookSandboxPreparationError }
export { probeLinuxIsolation } from '../runtime/src/platform/linux-isolation.js'
export { mapWsl2Path, wslUncDistro } from '../runtime/src/platform/wsl2-isolation.js'
// Shared transport accepts an already validated numeric destination, preserving DNS pinning.
export {
  tunnelThroughProxy,
  resolveParentProxyUrl
} from '../runtime/src/gateway/command-gateway.js'
export type {
  NotebookNetworkAccessRequest,
  NotebookNetworkDecisionHandler,
  NotebookNetworkParentProxy,
  NotebookFilesystemPolicy,
  NotebookNetworkPolicy,
  NotebookNetworkSandboxOptions,
  NotebookNetworkSandboxStatus,
  NotebookSandboxCommand,
  NotebookSandboxCleanupReason,
  NotebookSandboxCleanupResult,
  NotebookSandboxProcessOutcome,
  NotebookSandboxProcessState,
  NotebookSandboxTarget,
  NotebookSandboxResources,
  NotebookSandboxedProcess,
  NotebookTrustBundle
} from './types.js'

export {
  formatNetworkHostname,
  normalizeRequestedHost,
  reviewPrivateDestination,
  validPrivateDestination
} from '../runtime/src/gateway/address-policy.js'
