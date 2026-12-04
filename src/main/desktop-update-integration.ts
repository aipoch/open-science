import { readRuntimeExitOutcome } from './runtime-stop-confirmation'
import { recoverInstallationAfterSystemRestart } from './update/installation-reboot-recovery'
import type { DebSystemdGate } from './update/deb-systemd-gate'
import { resumeBoundInstallationExecutor } from './update/installation-executor'
import { randomUUID } from 'node:crypto'
import { realpathSync } from 'node:fs'
import {
  UpdateLifecycleError,
  type UpdateApplyOptions,
  type UpdateRecoveryStatus,
  type UpdateStatus
} from '../shared/update'
import type { DesktopRuntimeClient } from './desktop-runtime-client'
import type { RuntimeStartupOptions } from './desktop-runtime-info'
import type { RuntimeDirectoryLease } from './runtime-ownership'
import { RuntimeStopError, isRuntimeProcessAlive } from './runtime-stop-confirmation'
import type { CreateStrategyOptions } from './update/create-strategy'
import {
  captureInstallationHelperExit,
  advanceInstallationUpdate,
  advanceInstallationUpdateAsync,
  beginInstallationUpdateAsync,
  checkInstallationResultAsync,
  finishInstallationRecoveryAsync,
  completeInstallationStartupAsync,
  inspectInstallationUpdate,
  inspectInstallationAvailability,
  installationRecoveryStatus,
  installationRootForEntry,
  releasePreparingInstallationUpdate,
  type InstallationLocation,
  type InstallationManifest,
  type InstallationUpdateRecord
} from './update/installation-protection'
import type { InstallReadiness } from './update/strategy'

/** A cancelled read must reject locally and also cancel the remote host operation when supported. */
async function boundedRead<T>(
  read: (signal: AbortSignal) => Promise<T>,
  signal: AbortSignal
): Promise<T> {
  signal.throwIfAborted()
  const timeout = new AbortController()
  const combined = AbortSignal.any([signal, timeout.signal])
  let timer: ReturnType<typeof setTimeout> | undefined
  let onAbort: (() => void) | undefined
  try {
    const operation = read(combined)
    const cancellation = new Promise<never>((_, reject) => {
      onAbort = () =>
        reject(signal.reason ?? new Error('The service readiness check was cancelled.'))
      signal.addEventListener('abort', onAbort, { once: true })
      timer = setTimeout(() => {
        const error = new Error('The service readiness check timed out.')
        timeout.abort(error)
        reject(error)
      }, 15_000)
    })
    return await Promise.race([operation, cancellation])
  } finally {
    if (timer) clearTimeout(timer)
    if (onAbort) signal.removeEventListener('abort', onAbort)
  }
}

/** Owns the reversible service stop separately from irreversible installer handoff. */
export function createDesktopUpdateIntegration(options: {
  location: InstallationLocation
  client(): DesktopRuntimeClient
  currentVersion: string
  allowedProcessIds(): number[]
  // NSIS handles live file locks after Desktop has saved its state and stopped its runtime.
  installerHandlesOccupancy?: boolean
  verifyArtifact(status: UpdateStatus, signal?: AbortSignal): Promise<InstallationManifest>
  // True when the downloaded channel lacks supervised-replacement acceptance. Such installs keep
  // the electron-updater handoff after the runtime stop.
  legacyInstall?(status: UpdateStatus): boolean
  preparedDebGate?(): DebSystemdGate | undefined
  verifyInstallerReady?(): Promise<void>
  flushRenderer?(phase: 'preflight' | 'final'): Promise<void>
  validateConfiguration(config: RuntimeStartupOptions): void
  setClosing(value: boolean): void
  retainLease(lease: RuntimeDirectoryLease): void
  restart(config: RuntimeStartupOptions): Promise<void>
  reconnectOriginal?(): Promise<void>
  onHandoff(): void
  onStopped(): void
  onProgress?(status: Partial<UpdateStatus>): void
}): Pick<
  CreateStrategyOptions,
  | 'prepareInstall'
  | 'installGate'
  | 'beforeInstallHandoff'
  | 'cancelInstall'
  | 'recoverInstall'
  | 'recheckInstall'
  | 'releaseInstallHandoff'
> {
  let record: InstallationUpdateRecord | undefined = inspectInstallationUpdate(options.location)
  type RuntimeTarget = Pick<InstallationUpdateRecord, 'runtime' | 'startupOptions'>
  let legacy: (RuntimeTarget & { stopped: boolean }) | undefined
  let gatedClient: DesktopRuntimeClient | undefined
  let consent: { token: string; generation: string } | undefined
  let pending: Promise<unknown> | undefined
  let cancellation = new AbortController()
  let cancelRequested = false
  let waitForHelpers: ReturnType<typeof captureInstallationHelperExit> | undefined
  const checkCancellation = (): void => {
    if (cancelRequested)
      throw new UpdateLifecycleError('user-cancelled', 'Installation was cancelled before handoff.')
  }
  let pendingRestart:
    | {
        config: RuntimeStartupOptions
        outcome: UpdateStatus['outcome']
        state: UpdateStatus['state']
        operationId: string
      }
    | undefined
  const legacyStoppedRecovery = (canRetryInstall = false): UpdateRecoveryStatus => ({
    phase: 'stopped',
    runtime: 'stopped-unclean',
    installation: 'unchanged',
    canCancel: true,
    canRecover: true,
    canRetryInstall
  })
  const recovery = (): ReturnType<typeof installationRecoveryStatus> | undefined =>
    record
      ? installationRecoveryStatus(record)
      : legacy?.stopped
        ? legacyStoppedRecovery()
        : undefined
  const confirmRuntimeTarget = async (
    client: DesktopRuntimeClient,
    target: RuntimeTarget
  ): Promise<void> => {
    const info = await boundedRead((signal) => client.refreshControl(signal), cancellation.signal)
    if (
      options.client() !== client ||
      info.control !== 'granted' ||
      info.generation !== target.runtime.generation ||
      client.processId() !== target.runtime.pid ||
      JSON.stringify(info.startupOptions) !== JSON.stringify(target.startupOptions)
    )
      throw new UpdateLifecycleError(
        'runtime-not-controlled',
        'The confirmed service configuration has changed.',
        recovery()
      )
  }
  const abortRuntimeGate = async (): Promise<void> => {
    if (!gatedClient) return
    await gatedClient.invokeHost('desktop:update-abort')
    gatedClient = undefined
  }
  const deferPreparingMacInstall = (): void => {
    if (process.platform !== 'darwin' || record?.phase !== 'preparing') return
    releasePreparingInstallationUpdate(options.location, record.operationId)
    record = undefined
  }
  const inspectStoppedLegacyInstallation = async (signal: AbortSignal): Promise<void> => {
    if (options.installerHandlesOccupancy) return
    try {
      // The exited Runtime and its remaining helpers no longer receive an occupancy exemption.
      await inspectInstallationAvailability(
        {
          ...options.location,
          allowedProcessIds: options.allowedProcessIds,
          requireIdle: process.platform === 'darwin'
        },
        signal
      )
      signal.throwIfAborted()
    } catch (error) {
      signal.throwIfAborted()
      if (error instanceof UpdateLifecycleError)
        throw new UpdateLifecycleError(
          error.reason,
          error.message,
          { ...error.recovery, ...legacyStoppedRecovery() },
          { cause: error }
        )
      throw error
    }
  }
  const exclusive = async <T>(run: () => Promise<T>): Promise<T> => {
    if (pending)
      throw new UpdateLifecycleError(
        'installation-busy',
        'An installation action is still running.',
        recovery()
      )
    const operation = run()
    pending = operation
    try {
      return await operation
    } finally {
      if (pending === operation) pending = undefined
    }
  }
  const publish = (): void => {
    options.onProgress?.({ recovery: recovery() })
  }
  const reset: Partial<UpdateStatus> = {
    error: undefined,
    outcome: undefined,
    diagnostics: undefined,
    reason: undefined,
    recovery: undefined,
    cliConfirmation: undefined,
    blockedBy: undefined,
    blockedTasks: undefined,
    canForce: undefined
  }
  const recover = (cancel: boolean): Promise<Partial<UpdateStatus>> =>
    exclusive(async () => {
      if (pendingRestart) {
        await options.restart(pendingRestart.config)
        await completeInstallationStartupAsync(options.location, pendingRestart.operationId)
        const result = { ...reset, state: pendingRestart.state, outcome: pendingRestart.outcome }
        pendingRestart = undefined
        options.setClosing(false)
        return result
      }
      if (!record) {
        consent = undefined
        if (legacy) {
          const active = legacy
          legacy = undefined
          try {
            if (active.stopped) await options.restart(active.startupOptions)
            else await abortRuntimeGate()
          } finally {
            options.setClosing(false)
          }
        }
        return { ...reset, state: 'ready', outcome: 'cancelled' }
      }
      options.onProgress?.({
        recovery: {
          ...installationRecoveryStatus(record),
          phase: cancel ? 'cancelling' : 'recovering'
        }
      })
      const old = record
      const reboot = await recoverInstallationAfterSystemRestart(
        options.location,
        old.operationId,
        {
          version: options.currentVersion,
          allowedProcessIds: options.allowedProcessIds
        }
      )
      let result: 'unchanged' | 'verified' | 'incomplete'
      let intent: 'cancel' | 'complete'
      let config: RuntimeStartupOptions
      let liveRecovered = false
      if (reboot) {
        result = reboot.intent === 'complete' ? 'verified' : 'unchanged'
        intent = reboot.intent
        config = reboot.startupOptions
      } else {
        result = await checkInstallationResultAsync(options.location).catch(async (error) => {
          if (old.phase !== 'handoff' || !old.executor) throw error
          await resumeBoundInstallationExecutor(options.location, old.operationId)
          return checkInstallationResultAsync(options.location)
        })
        if (result === 'incomplete')
          return {
            reason: 'install-failed',
            recovery: {
              ...installationRecoveryStatus(old),
              installation: result,
              canCancel: false,
              canRetryInstall: false
            }
          }
        if (old.phase === 'stopping' && isRuntimeProcessAlive(old.runtime.pid)) {
          if (!options.reconnectOriginal)
            throw new UpdateLifecycleError(
              'runtime-stop-timeout',
              'The original service is still alive. Reconnect to it and finish its pending shutdown before recovering.',
              recovery()
            )
          await options.reconnectOriginal()
          const active = options.client()
          const info = await active.refreshControl()
          if (
            active.processId() !== old.runtime.pid ||
            info.generation !== old.runtime.generation ||
            info.control !== 'granted' ||
            JSON.stringify(info.startupOptions) !== JSON.stringify(old.startupOptions)
          )
            throw new UpdateLifecycleError(
              'runtime-not-controlled',
              'The original service identity or control could not be recovered.',
              recovery()
            )
          // Server rejects this during shutdown or unsettled lifecycle operations, including on a new socket.
          await active.invokeHost('desktop:update-abort')
          gatedClient = undefined
          liveRecovered = true
        }
        if (old.phase === 'stopping' && !liveRecovered) {
          // Repeat exact process-exit and directory-lock proof. Ordinary cleanup degradation
          // is diagnostic evidence; actual installation occupancy remains a separate gate.
          let lease: RuntimeDirectoryLease
          try {
            lease = await options.client().waitForStopped(undefined, false)
          } catch (cause) {
            if (!(cause instanceof RuntimeStopError)) throw cause
            options.onProgress?.({
              diagnostics: JSON.stringify(
                { code: cause.code, message: cause.message, evidence: cause.evidence },
                null,
                2
              )
            })
            throw new UpdateLifecycleError(
              cause.code,
              'The service exit or directory ownership could not be confirmed. Inspect the shutdown diagnostics and retry before replacing installation files.',
              {
                ...installationRecoveryStatus(old),
                runtime: cause.code === 'runtime-stop-unclean' ? 'stopped-unclean' : 'unknown',
                canRetryInstall: false,
                canRecover: true
              },
              { cause }
            )
          }
          options.retainLease(lease)
          gatedClient = undefined
          const clean =
            (await readRuntimeExitOutcome(
              old.startupOptions.configRoot,
              old.runtime.generation,
              old.runtime.pid
            )) === 'clean'
          record = advanceInstallationUpdate(
            options.location,
            old.operationId,
            'stopped',
            clean,
            true
          )
          options.onStopped()
        }
        // Abort this attempt's task gate before clearing protection.
        if (old.phase === 'preparing') await abortRuntimeGate()
        intent = result === 'verified' && !cancel ? 'complete' : 'cancel'
        config = await finishInstallationRecoveryAsync(options.location, old.operationId, intent)
      }
      record = undefined
      pendingRestart = {
        config,
        operationId: old.operationId,
        state: intent === 'complete' ? 'up-to-date' : 'ready',
        outcome: intent === 'complete' ? 'installed' : cancel ? 'cancelled' : 'recovered'
      }
      if (reboot || (old.phase !== 'preparing' && !liveRecovered)) {
        try {
          await options.restart(config)
        } catch (cause) {
          throw new UpdateLifecycleError(
            'install-failed',
            'The installation was verified, but the service or original data is not ready.',
            {
              phase: 'recovering',
              runtime: 'unknown',
              installation: result,
              canCancel: false,
              canRetryInstall: false,
              canRecover: true
            },
            { cause }
          )
        }
      }
      await completeInstallationStartupAsync(options.location, old.operationId)
      const resultStatus = {
        ...reset,
        state: pendingRestart.state,
        outcome: pendingRestart.outcome
      }
      pendingRestart = undefined
      options.setClosing(false)
      return resultStatus
    })
  const prepareRuntimeStop = async (
    target: RuntimeTarget,
    apply: UpdateApplyOptions | undefined
  ): Promise<{ client: DesktopRuntimeClient; result: InstallReadiness }> => {
    const client = options.client()
    await options.flushRenderer?.('preflight')
    checkCancellation()
    await confirmRuntimeTarget(client, target)
    gatedClient = client
    const result = (await client.invokeHost('desktop:update-gate', [
      apply ?? {}
    ])) as InstallReadiness
    if ((!result.completed || !result.reaped) && !result.stopAuthorized) {
      // The backend releases its admission holds before returning a refusal.
      gatedClient = undefined
      return { result, client }
    }
    checkCancellation()
    await options.flushRenderer?.('final')
    checkCancellation()
    await confirmRuntimeTarget(client, target)
    return { result, client }
  }
  const legacyGate = async (
    active: NonNullable<typeof legacy>,
    apply: UpdateApplyOptions | undefined
  ): Promise<InstallReadiness> => {
    if (active.stopped)
      return { completed: true, reaped: false, runtimeStopped: true, recovery: recovery() }
    options.setClosing(true)
    try {
      const { result, client } = await prepareRuntimeStop(active, apply)
      if ((!result.completed || !result.reaped) && !result.stopAuthorized) {
        legacy = undefined
        options.setClosing(false)
        return result
      }
      checkCancellation()
      options.onProgress?.({
        recovery: {
          phase: 'stopping',
          runtime: 'running',
          installation: 'unchanged',
          canCancel: false,
          canRecover: false,
          canRetryInstall: false
        }
      })
      const lease = await client.stopRuntime('update')
      active.stopped = true
      gatedClient = undefined
      options.retainLease(lease)
      options.onStopped()
      return { ...result, runtimeStopped: true }
    } catch (error) {
      if (!active.stopped) {
        await abortRuntimeGate().catch(() => undefined)
        options.setClosing(false)
      }
      if (error instanceof RuntimeStopError) {
        options.onProgress?.({
          diagnostics: JSON.stringify(
            { code: error.code, message: error.message, evidence: error.evidence },
            null,
            2
          )
        })
        throw new UpdateLifecycleError(error.code, error.message, undefined, { cause: error })
      }
      throw error
    }
  }
  return {
    prepareInstall: (status, apply = {}) =>
      exclusive(async () => {
        cancelRequested = false
        cancellation = new AbortController()
        if (legacy?.stopped) {
          await inspectStoppedLegacyInstallation(cancellation.signal)
          checkCancellation()
          return undefined
        }
        legacy = undefined
        if (pendingRestart)
          return {
            reason: 'install-failed',
            recovery: {
              phase: 'recovering',
              runtime: 'unknown',
              installation: 'unchanged',
              canCancel: false,
              canRecover: true,
              canRetryInstall: false
            }
          }
        if (record) {
          if (record.phase === 'handoff') return { reason: 'install-failed', recovery: recovery() }
          if (record.phase === 'stopping')
            return { reason: 'runtime-stop-unclean', recovery: recovery() }
          if (record.phase === 'preparing') {
            const active = options.client()
            await confirmRuntimeTarget(active, record)
            options.validateConfiguration(record.startupOptions)
          }
          return undefined
        }
        const client = options.client()
        const info = await boundedRead(
          (signal) => client.refreshControl(signal),
          cancellation.signal
        )
        if (info.control !== 'granted' || options.client() !== client)
          throw new UpdateLifecycleError(
            'runtime-not-controlled',
            'Another Desktop controls this service.',
            {
              phase: 'preparing',
              runtime: 'running',
              installation: 'unchanged',
              canCancel: true,
              canRecover: false,
              canRetryInstall: false,
              detail:
                info.controlReason === 'operation-pending' ? 'operation-pending' : 'controller-held'
            }
          )
        options.validateConfiguration(info.startupOptions)
        const runtime = {
          pid: client.processId(),
          generation: info.generation,
          configRoot: info.startupOptions.configRoot
        }
        if (info.launch === 'cli') {
          if (
            !consent ||
            consent.generation !== info.generation ||
            apply.cliConsentToken !== consent.token
          ) {
            consent = { token: randomUUID(), generation: info.generation }
            return {
              cliConfirmation: {
                token: consent.token,
                pid: client.processId(),
                port: info.startupOptions.port,
                source:
                  realpathSync(installationRootForEntry(info.entryPath)) ===
                  realpathSync(options.location.installationRoot)
                    ? 'this-installation'
                    : 'another-installation',
                entryPath: info.entryPath
              }
            }
          }
        }
        if (!status.latest)
          throw new UpdateLifecycleError('install-failed', 'The target version is unavailable.')
        options.onProgress?.({
          cliConfirmation: undefined,
          recovery: {
            phase: 'preparing',
            runtime: 'running',
            installation: 'unchanged',
            canCancel: true,
            canRecover: false,
            canRetryInstall: false
          }
        })
        if (options.legacyInstall?.(status)) {
          if (!options.installerHandlesOccupancy)
            await inspectInstallationAvailability(
              {
                ...options.location,
                runtime,
                allowedProcessIds: options.allowedProcessIds,
                requireIdle: process.platform === 'darwin'
              },
              cancellation.signal
            )
          checkCancellation()
          legacy = { runtime, startupOptions: info.startupOptions, stopped: false }
          return undefined
        }
        const targetManifest = await options.verifyArtifact(status, cancellation.signal)
        checkCancellation()
        record = await beginInstallationUpdateAsync(
          {
            ...options.location,
            currentVersion: options.currentVersion,
            targetVersion: status.latest,
            targetManifest,
            preparedDebGate: options.preparedDebGate?.(),
            runtime,
            startupOptions: info.startupOptions,
            allowedProcessIds: options.allowedProcessIds
          },
          cancellation.signal
        )
        consent = undefined
        publish()
        return undefined
      }),
    installGate: (apply) =>
      exclusive(async () => {
        checkCancellation()
        if (legacy) return legacyGate(legacy, apply)
        if (!record)
          throw new UpdateLifecycleError('install-failed', 'Installation protection is missing.')
        if (record.phase === 'stopped' && (record.stoppedClean || record.runtimeExited))
          return {
            completed: true,
            reaped: record.stoppedClean === true,
            runtimeStopped: true,
            recovery: recovery()
          }
        if (record.phase !== 'preparing')
          throw new UpdateLifecycleError(
            'install-failed',
            'The installation requires recovery.',
            recovery()
          )
        await options.verifyInstallerReady?.()
        checkCancellation()
        options.setClosing(true)
        let stopped = false
        try {
          const { result, client } = await prepareRuntimeStop(record, apply)
          if ((!result.completed || !result.reaped) && !result.stopAuthorized) {
            deferPreparingMacInstall()
            options.setClosing(false)
            return { ...result, recovery: recovery() }
          }
          checkCancellation()
          waitForHelpers = captureInstallationHelperExit(options.location, record.runtime)
          record = advanceInstallationUpdate(options.location, record.operationId, 'stopping')
          publish()
          const lease = await client.stopRuntime('update')
          gatedClient = undefined
          options.retainLease(lease)
          const clean =
            (await readRuntimeExitOutcome(
              record.startupOptions.configRoot,
              record.runtime.generation,
              record.runtime.pid
            )) === 'clean'
          record = advanceInstallationUpdate(
            options.location,
            record.operationId,
            'stopped',
            clean,
            true
          )
          stopped = true
          options.onStopped()
          publish()
          return { ...result, runtimeStopped: true, recovery: recovery() }
        } catch (error) {
          // Any failure before a confirmed stop must not leave the app locked in its closing state.
          if (!stopped) options.setClosing(false)
          if (error instanceof RuntimeStopError) {
            options.onProgress?.({
              diagnostics: JSON.stringify(
                { code: error.code, message: error.message, evidence: error.evidence },
                null,
                2
              )
            })
            throw new UpdateLifecycleError(error.code, error.message, recovery(), { cause: error })
          }
          throw error
        }
      }),
    beforeInstallHandoff: async () => {
      checkCancellation()
      return exclusive(async () => {
        checkCancellation()
        if (legacy) {
          await inspectStoppedLegacyInstallation(cancellation.signal)
          checkCancellation()
          options.onProgress?.({
            recovery: {
              phase: 'handoff',
              runtime: 'stopped-unclean',
              installation: 'unchanged',
              canCancel: false,
              canRecover: false,
              canRetryInstall: false
            }
          })
          options.onHandoff()
          return
        }
        if (!record)
          throw new UpdateLifecycleError('install-failed', 'Installation protection is missing.')
        await (waitForHelpers ?? captureInstallationHelperExit(options.location, record.runtime))(
          cancellation.signal
        )
        checkCancellation()
        record = await advanceInstallationUpdateAsync(
          options.location,
          record.operationId,
          'handoff',
          undefined,
          { allowedProcessIds: options.allowedProcessIds(), signal: cancellation.signal }
        )
        options.onHandoff()
        publish()
      })
    },
    cancelInstall: async () => {
      cancelRequested = true
      cancellation.abort()
      // Teardown cannot be undone while still settling. Wait for its proof, then restore service.
      while (pending) {
        await pending.catch(() => undefined)
        await Promise.resolve()
      }
      return recover(true)
    },
    recoverInstall: () => recover(false),
    recheckInstall: () =>
      exclusive(async () => {
        cancellation = new AbortController()
        const checking = cancellation.signal
        options.onProgress?.({
          outcome: undefined,
          recovery: {
            phase: 'checking',
            runtime: record?.stoppedClean
              ? 'stopped-clean'
              : legacy?.stopped
                ? 'stopped-unclean'
                : 'running',
            installation: 'unchanged',
            canCancel: record?.phase !== 'handoff',
            canRetryInstall: false,
            canRecover: Boolean(record || legacy?.stopped)
          }
        })
        try {
          if (pendingRestart)
            return {
              reason: 'install-failed',
              recovery: {
                phase: 'recovering',
                runtime: 'unknown',
                installation: 'unchanged',
                canCancel: false,
                canRetryInstall: false,
                canRecover: true
              }
            }
          if (legacy?.stopped) {
            await inspectStoppedLegacyInstallation(checking)
            return { ...reset, recovery: legacyStoppedRecovery(true) }
          }
          if (record && record.phase !== 'preparing') {
            if (record.phase === 'stopping' && !isRuntimeProcessAlive(record.runtime.pid)) {
              try {
                const lease = await options.client().waitForStopped(undefined, false)
                options.retainLease(lease)
                gatedClient = undefined
                const clean =
                  (await readRuntimeExitOutcome(
                    record.runtime.configRoot,
                    record.runtime.generation,
                    record.runtime.pid
                  )) === 'clean'
                record = advanceInstallationUpdate(
                  options.location,
                  record.operationId,
                  'stopped',
                  clean,
                  true
                )
                options.onStopped()
              } catch (error) {
                if (!(error instanceof RuntimeStopError)) throw error
                checking.throwIfAborted()
                return {
                  ...reset,
                  reason: error.code,
                  diagnostics: JSON.stringify(
                    { code: error.code, message: error.message, evidence: error.evidence },
                    null,
                    2
                  ),
                  recovery: {
                    ...installationRecoveryStatus(record),
                    runtime: 'stopped-unclean',
                    canRetryInstall: false
                  }
                }
              }
            }
            await inspectInstallationAvailability(
              {
                ...options.location,
                ...(record.phase === 'stopping' ? { runtime: record.runtime } : {}),
                allowedProcessIds: options.allowedProcessIds()
              },
              checking
            )
            const installation = await checkInstallationResultAsync(options.location, checking)
            checking.throwIfAborted()
            return {
              ...reset,
              reason:
                installation === 'incomplete'
                  ? 'install-failed'
                  : record.phase === 'stopping'
                    ? 'runtime-stop-timeout'
                    : undefined,
              recovery: { ...installationRecoveryStatus(record), installation }
            }
          }
          const client = options.client()
          const info = await boundedRead(
            (readSignal) => client.refreshControl(readSignal),
            checking
          )
          checking.throwIfAborted()
          if (info.control !== 'granted')
            return {
              ...reset,
              reason: 'runtime-not-controlled',
              recovery: {
                phase: 'preparing',
                runtime: 'running',
                installation: 'unchanged',
                canCancel: true,
                canRecover: false,
                canRetryInstall: false,
                detail:
                  info.controlReason === 'operation-pending'
                    ? 'operation-pending'
                    : 'controller-held'
              }
            }
          if (
            record &&
            (record.runtime.pid !== client.processId() ||
              record.runtime.generation !== info.generation ||
              JSON.stringify(record.startupOptions) !== JSON.stringify(info.startupOptions))
          )
            throw new UpdateLifecycleError(
              'runtime-not-controlled',
              'The confirmed service changed; cancel this update before checking a replacement service.'
            )
          options.validateConfiguration(info.startupOptions)
          if (!options.installerHandlesOccupancy)
            await inspectInstallationAvailability(
              {
                ...options.location,
                runtime: {
                  pid: client.processId(),
                  generation: info.generation,
                  configRoot: info.startupOptions.configRoot
                },
                allowedProcessIds: options.allowedProcessIds,
                requireIdle: process.platform === 'darwin' && !record
              },
              checking
            )
          const current = (await boundedRead(
            (readSignal) => client.invokeHost('desktop:update-inspect', [], readSignal),
            checking
          )) as InstallReadiness
          checking.throwIfAborted()
          return {
            ...reset,
            reason: current.reason ?? (current.blockedBy?.length ? 'active-work' : undefined),
            blockedBy: current.blockedBy,
            blockedTasks: current.blockedTasks,
            canForce: current.canForce === true,
            recovery: {
              ...(recovery() ?? {
                phase: 'preparing' as const,
                runtime: 'running' as const,
                installation: 'unchanged' as const,
                canCancel: true,
                canRecover: false
              }),
              canRetryInstall: !current.reason && !current.blockedBy?.length
            }
          }
        } catch (error) {
          checking.throwIfAborted()
          return {
            ...reset,
            reason: error instanceof UpdateLifecycleError ? error.reason : 'runtime-not-controlled',
            error:
              error instanceof Error ? error.message : 'The current service could not be checked.',
            recovery:
              error instanceof UpdateLifecycleError && error.recovery
                ? error.recovery
                : {
                    ...(recovery() ?? {
                      phase: 'preparing',
                      runtime: 'running',
                      installation: 'unchanged',
                      canCancel: true,
                      canRecover: false
                    }),
                    canRetryInstall: false
                  }
          }
        }
      }),
    releaseInstallHandoff: () => {
      if (legacy && !record) {
        const active = legacy
        legacy = undefined
        const release = exclusive(async () => {
          try {
            if (active.stopped) await options.restart(active.startupOptions)
            else await abortRuntimeGate()
            options.onProgress?.({ recovery: undefined })
          } finally {
            options.setClosing(false)
          }
        })
        void release.catch((error: unknown) =>
          options.onProgress?.({
            reason: 'runtime-not-controlled',
            error: error instanceof Error ? error.message : 'The live service could not resume.',
            recovery: undefined
          })
        )
        return
      }
      if (
        record?.phase !== 'preparing' ||
        pending ||
        (!gatedClient && process.platform !== 'darwin')
      )
        return
      const abort = exclusive(async () => {
        try {
          await abortRuntimeGate()
          deferPreparingMacInstall()
          publish()
        } finally {
          options.setClosing(false)
        }
      })
      void abort.catch((error: unknown) =>
        options.onProgress?.({
          reason: 'runtime-not-controlled',
          error: error instanceof Error ? error.message : 'The live service could not resume.',
          recovery: recovery()
        })
      )
    }
  }
}
