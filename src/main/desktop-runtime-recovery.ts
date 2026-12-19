import { isRuntimeProcessAlive } from './runtime-stop-confirmation'
import { createLogger } from '@aipoch/diagnostics/node'
import { DesktopBackendStartupError } from './backend-startup'
import {
  classifyCredentialFailure,
  isTransientWindowsLiveProofFailure
} from './credential-identity/diagnostic'
import { projectDiagnosticError } from './session-diagnostics/detail'
import { setTimeout as delay } from 'node:timers/promises'
import type { ChildProcess } from 'node:child_process'
import type { DesktopRuntimeClient } from './desktop-runtime-client'
import type { ServiceLifetimeRecord } from './local-service-lifetime'
import type { DesktopRuntimeRecoveryState } from '../shared/desktop-runtime-recovery'

const log = createLogger('desktop-runtime-recovery')
const deadlineReached = new Error('Desktop recovery deadline reached.')
type TrackLaunch = (child: ChildProcess) => void
type CredentialFailure = ReturnType<typeof classifyCredentialFailure>

export class RuntimeRecoveryStoppedError extends Error {
  constructor(
    message: string,
    readonly reason: 'crash-limit' | 'service-stopped' = 'service-stopped'
  ) {
    super(message)
  }
}

/** A user action can authorize only its exact observed stop, never a later generation's stop. */
export function assertDesktopRuntimeRestartAllowed(
  intent: ServiceLifetimeRecord | undefined,
  authorization: ServiceLifetimeRecord | undefined,
  blocked: boolean
): void {
  if (blocked || (intent?.stopping && JSON.stringify(intent) !== JSON.stringify(authorization)))
    throw new RuntimeRecoveryStoppedError('The local service was intentionally stopped.')
}

/** One recovery round ends only after activation and renderer state synchronization. */
export function createDesktopRuntimeRecovery(options: {
  client: DesktopRuntimeClient
  startedProcess?: ChildProcess
  connect(signal: AbortSignal): Promise<DesktopRuntimeClient>
  discover?(
    signal: AbortSignal,
    authorization: ServiceLifetimeRecord | undefined
  ): Promise<DesktopRuntimeClient | undefined>
  repair?(signal: AbortSignal, trackLaunch: TrackLaunch): Promise<DesktopRuntimeClient>
  activate(
    client: DesktopRuntimeClient,
    signal: AbortSignal,
    readyForSnapshots: () => void
  ): Promise<void>
  discard?(client: DesktopRuntimeClient): void
  onState(state: DesktopRuntimeRecoveryState): void
  timeoutMs?: number
  automatic?: boolean
  reviewRestart?(generation: string): Promise<ServiceLifetimeRecord | undefined>
  restart?(
    signal: AbortSignal,
    authorization: ServiceLifetimeRecord | undefined,
    trackLaunch: TrackLaunch,
    credentialRetry: boolean
  ): Promise<DesktopRuntimeClient>
}): {
  state(): DesktopRuntimeRecoveryState
  disconnect(client: DesktopRuntimeClient): void
  reconnect(): Promise<DesktopRuntimeRecoveryState>
  setClosing(closing: boolean): void
  setShutdownProgress(active: boolean): void
} {
  let processId = options.client.processId()
  let generation = options.client.runtimeInfo().generation
  let current = options.client
  let pendingCandidate: DesktopRuntimeClient | undefined
  let repairing = false
  let state: DesktopRuntimeRecoveryState = {
    phase: 'connected',
    epoch: 0,
    closing: false,
    generation
  }
  let attempt: Promise<DesktopRuntimeRecoveryState> | undefined
  let cancellation: AbortController | undefined
  const publish = (next: DesktopRuntimeRecoveryState): void => {
    state = next
    options.onState(next)
  }
  const childAlive = (): boolean => isRuntimeProcessAlive(processId)
  let roundDeadline = 0
  let retryTimer: ReturnType<typeof setTimeout> | undefined
  let stopped = false
  let restartAuthorization: Promise<ServiceLifetimeRecord | undefined> | undefined
  let pendingRestartedGeneration: string | undefined
  let crashedGeneration: string | undefined
  let crashes: number[] = []
  let lastFailure:
    | {
        failureGeneration: string
        failurePid: number
        operation: string
        error: ReturnType<typeof projectDiagnosticError>
        startupStage?: DesktopBackendStartupError['stage']
        startupFailure?: CredentialFailure
      }
    | undefined
  let startupChild: ChildProcess | undefined
  let launchBlocked = false
  let credentialRetry: 'pending' | 'spent' | 'skipped' | undefined
  let proofRetryCount: 0 | 1 = 0
  const trackLaunch = (child: ChildProcess, retriedCredentials = false): void => {
    if (child.pid === undefined) return
    startupChild = child
    if (retriedCredentials) proofRetryCount = 1
  }
  const startupChildExited = (): boolean =>
    startupChild !== undefined &&
    (startupChild.exitCode !== null || startupChild.signalCode !== null)
  const publishFailure = (
    timedOut: boolean,
    stopReason?:
      | RuntimeRecoveryStoppedError['reason']
      | 'credential-recovery-required'
      | 'startup-not-retryable',
    unavailable = false
  ): void => {
    const { startupFailure, ...attemptFailure } = lastFailure ?? {}
    const diagnostics = {
      generation,
      pid: processId,
      reason: stopReason ?? (timedOut ? 'recovery-timeout' : 'attempt-failed'),
      timedOut,
      crashesInWindow: crashes.length,
      ...attemptFailure,
      ...(credentialRetry || startupFailure?.diagnostic?.code === 'live-proof-failed'
        ? { proofRetryCount }
        : {})
    }
    log.warn('desktop runtime recovery failed', {
      ...diagnostics,
      ...(startupFailure ? { startupFailure } : {})
    })
    publish({
      ...state,
      reason: stopReason ?? (timedOut ? 'recovery-timeout' : state.reason),
      diagnostics: JSON.stringify(
        {
          ...diagnostics,
          ...(startupFailure
            ? {
                credentialReason: startupFailure.reason,
                credentialDiagnostic: startupFailure.diagnostic
              }
            : {})
        },
        null,
        2
      ),
      phase:
        options.automatic && !stopped && !timedOut && !state.closing
          ? 'reconnecting'
          : (!timedOut && (unavailable || state.phase === 'unavailable')) || !childAlive()
            ? 'unavailable'
            : 'disconnected'
    })
  }
  const finishExpired = (): boolean => {
    if (stopped || state.closing || Date.now() < roundDeadline) return false
    if (state.reason !== 'recovery-timeout') publishFailure(true)
    return true
  }
  const schedule = (): void => {
    if (!options.automatic || attempt || state.closing || stopped || state.phase === 'connected')
      return
    roundDeadline ||= Date.now() + (options.timeoutMs ?? 12_000)
    clearTimeout(retryTimer)
    if (finishExpired()) return
    retryTimer = setTimeout(
      () => {
        void owner.reconnect(true)
      },
      Math.min(250, roundDeadline - Date.now())
    )
    retryTimer.unref?.()
  }
  const owner = {
    state: () => state,
    setShutdownProgress: (active: boolean) => publish({ ...state, shutdownProgress: active }),
    disconnect: (client: DesktopRuntimeClient) => {
      if (client !== current && client !== pendingCandidate) return
      // Retiring the failed original process is part of this explicit repair. Its exit must
      // not cancel the replacement; a pending replacement disconnect still cancels normally.
      if (repairing && client === current) return
      cancellation?.abort()
      // Keep the lost connection observable if quit is canceled; schedule() still
      // prevents reconnecting while shutdown owns the attachment.
      if (state.phase === 'connected') restartAuthorization = undefined
      publish({
        ...state,
        reason: stopped ? state.reason : childAlive() ? 'connection-lost' : 'process-exited',
        phase:
          options.automatic && !stopped
            ? 'reconnecting'
            : childAlive()
              ? 'disconnected'
              : 'unavailable',
        epoch: state.epoch + 1
      })
      schedule()
    },
    setClosing: (closing: boolean) => {
      if (closing) {
        cancellation?.abort()
        clearTimeout(retryTimer)
      }
      publish({ ...state, closing })
      if (!closing) schedule()
    },
    reconnect: (automatic = false): Promise<DesktopRuntimeRecoveryState> => {
      if (attempt) return attempt
      // An automatic retry may already be queued when a manual repair stops this round.
      if (state.closing || state.phase === 'connected' || (automatic && stopped))
        return Promise.resolve(state)
      if (!automatic) {
        // Capture the exact generation at the explicit action, before activation can replace
        // index.ts's client. Every retry retains this same proof until the round settles.
        const reviewedGeneration = generation
        const hadExited = !childAlive()
        // Reconnect while A is alive cannot consent to a stop that arrives later, even if an
        // asynchronous read would return that stop before this round attempts a restart.
        restartAuthorization = hadExited
          ? options
              .reviewRestart?.(reviewedGeneration)
              .then((intent) =>
                intent?.stopping && intent.generation === reviewedGeneration
                  ? Object.freeze({ ...intent })
                  : undefined
              )
          : undefined
        void restartAuthorization?.catch(() => undefined)
        stopped = false
        crashes = []
        if (credentialRetry === 'pending') credentialRetry = 'skipped'
        if (!launchBlocked && !startupChild) lastFailure = undefined
        roundDeadline = Date.now() + (options.timeoutMs ?? 30_000)
      }
      if (automatic && finishExpired()) return Promise.resolve(state)
      if (!childAlive() && !options.restart && !launchBlocked && !startupChild) {
        publish({ ...state, phase: 'unavailable' })
        return Promise.resolve(state)
      }
      clearTimeout(retryTimer)
      const controller = new AbortController()
      cancellation = controller
      const checkDeadline = (): void => {
        if (Date.now() >= roundDeadline) controller.abort(deadlineReached)
        controller.signal.throwIfAborted()
      }
      const timer = setTimeout(
        () => controller.abort(deadlineReached),
        Math.max(1, roundDeadline - Date.now())
      )
      timer.unref()
      publish({
        ...state,
        phase: 'reconnecting',
        epoch: state.epoch + 1,
        reason: automatic ? state.reason : undefined,
        diagnostics: undefined
      })
      // Defer execution until attempt is assigned. A synchronous crash-limit/stop rejection must
      // not clear the slot before assignment leaves a settled Promise permanently occupying it.
      attempt = Promise.resolve().then(async () => {
        let candidate: DesktopRuntimeClient | undefined
        let operation = 'review-restart'
        try {
          const authorization = restartAuthorization
            ? await abortable(restartAuthorization, controller.signal)
            : undefined
          checkDeadline()
          const connection = (async () => {
            if (launchBlocked || startupChild || (automatic && credentialRetry === 'pending')) {
              operation = 'discover'
              const found = await options.discover?.(controller.signal, authorization)
              if (found) return found
              checkDeadline()
              // An empty owner file can also mean the child has not published it yet.
              // Only observed child exit can permit a fresh launch after a discovery miss.
              if (launchBlocked || startupChild) {
                if (!startupChildExited() || (automatic && launchBlocked)) return undefined
                startupChild = undefined
                launchBlocked = false
              }
            }
            const restarting = !childAlive()
            if (!restarting && credentialRetry === 'pending') credentialRetry = 'skipped'
            if (
              automatic &&
              restarting &&
              (credentialRetry === 'spent' || credentialRetry === 'skipped')
            ) {
              stopped = true
              return undefined
            }
            if (restarting && crashedGeneration !== generation) {
              crashedGeneration = generation
              crashes = crashes.filter((time) => Date.now() - time < 300_000)
              crashes.push(Date.now())
            }
            if (automatic && restarting && crashes.length >= 3)
              throw new RuntimeRecoveryStoppedError(
                'The local service exited three times within five minutes.',
                'crash-limit'
              )
            if (restarting && options.restart) {
              operation = 'restart'
              const retryingCredentials = automatic && credentialRetry === 'pending'
              if (retryingCredentials) credentialRetry = 'spent'
              return options.restart(
                controller.signal,
                authorization,
                retryingCredentials ? (child) => trackLaunch(child, true) : trackLaunch,
                retryingCredentials
              )
            }
            operation = 'connect'
            if (!automatic && options.repair) {
              try {
                return await options.connect(
                  AbortSignal.any([controller.signal, AbortSignal.timeout(2000)])
                )
              } catch {
                checkDeadline()
                repairing = true
                operation = 'repair'
                return options.repair(controller.signal, trackLaunch)
              }
            }
            return options.connect(controller.signal)
          })()
          void connection.then(
            (late) => {
              if (controller.signal.aborted) late?.close()
            },
            () => undefined
          )
          candidate = await abortable(connection, controller.signal)
          pendingCandidate = candidate
          checkDeadline()
          if (!candidate) {
            publishFailure(false, stopped ? 'startup-not-retryable' : undefined)
            return state
          }
          const candidatePid = candidate.processId()
          const candidateGeneration = candidate.runtimeInfo().generation
          const replacement = candidatePid !== processId || candidateGeneration !== generation
          const discovered = operation === 'discover'
          // An authenticated replacement closes the launch opportunity for this disconnect.
          // Readiness may still require another connection within the same round.
          if (discovered && credentialRetry === 'pending') credentialRetry = 'skipped'
          const mayReplace =
            operation === 'restart' ||
            discovered ||
            (operation === 'repair' && candidatePid !== processId)
          if ((replacement && !mayReplace) || !isRuntimeProcessAlive(candidatePid)) {
            throw new Error('The original desktop backend is no longer available.')
          }
          if (replacement) {
            processId = candidatePid
            generation = candidateGeneration
            pendingRestartedGeneration = generation
          }
          // A new socket can authenticate while its predecessor still owns cleanup. Do not
          // expose a usable conversation or cache spectator authority before that fence settles.
          operation = 'wait-for-control'
          await waitForDesktopRuntimeControl(candidate, controller.signal).catch(
            (error: unknown) => {
              if (discovered && error instanceof RuntimeStoppingError)
                throw new RuntimeRecoveryStoppedError(error.message)
              throw error
            }
          )
          checkDeadline()
          operation = 'activate'
          await abortable(
            options.activate(candidate, controller.signal, () => {
              checkDeadline()
              if (cancellation !== controller) throw new Error('Desktop attempt superseded.')
              publish({ ...state, phase: 'reconciling', generation })
            }),
            controller.signal
          )
          checkDeadline()
          // A successful round clears its retry block. Keep tracking a different child
          // until its exit is observed, even if a compatible backend won the directory.
          if (startupChild || replacement) launchBlocked = false
          if (startupChildExited() || startupChild?.pid === candidatePid) startupChild = undefined
          current = candidate
          candidate = undefined
          roundDeadline = 0
          lastFailure = undefined
          const retriedCredentials = automatic && proofRetryCount === 1
          credentialRetry = undefined
          proofRetryCount = 0
          publish({
            ...state,
            phase: 'connected',
            reason: undefined,
            diagnostics: undefined,
            ...(pendingRestartedGeneration
              ? { restartedGeneration: pendingRestartedGeneration }
              : {})
          })
          pendingRestartedGeneration = undefined
          restartAuthorization = undefined
          try {
            log.info('desktop runtime reconnected', {
              epoch: state.epoch,
              ...(retriedCredentials ? { proofRetryCount: 1 } : {})
            })
          } catch {
            // A diagnostic must not turn a successful reconnect into a failed attempt.
          }
        } catch (error) {
          const startup = error instanceof DesktopBackendStartupError ? error : undefined
          const launchFailed = operation === 'restart' || operation === 'repair'
          if (launchFailed && startup) {
            if (startup.canRetry) startupChild = undefined
            else launchBlocked = true
          }
          const credential = startup?.credentialFailure
          const startupFailure = credential
            ? classifyCredentialFailure(credential.reason, credential.diagnostic)
            : undefined
          const windowsCredentialFailure =
            process.platform === 'win32' && launchFailed ? startupFailure : undefined
          if (
            windowsCredentialFailure &&
            automatic &&
            operation === 'restart' &&
            credentialRetry === undefined &&
            options.discover &&
            startup?.canRetry &&
            startup.windowsLiveProofAttempt &&
            startup.stage === 'credentials' &&
            !controller.signal.aborted &&
            isTransientWindowsLiveProofFailure(windowsCredentialFailure)
          ) {
            credentialRetry = 'pending'
          }
          // A final deadline cancellation must not erase the preceding concrete failure.
          if (!(
            controller.signal.aborted &&
            (error === controller.signal.reason ||
              (error instanceof Error &&
                (error.name === 'AbortError' ||
                  error.message === 'Desktop reconnect canceled.'))) &&
            lastFailure
          )) {
            lastFailure = {
              failureGeneration: generation,
              failurePid: processId,
              operation,
              error: startupFailure
                ? { name: 'DesktopBackendStartupError' }
                : projectDiagnosticError(error),
              ...(startup ? { startupStage: startup.stage } : {}),
              ...(startupFailure ? { startupFailure } : {})
            }
          }
          const credentialRetryFailed =
            automatic &&
            !controller.signal.aborted &&
            ((operation === 'restart' && credentialRetry === 'spent') ||
              (operation === 'discover' && credentialRetry === 'pending'))
          const stopReason =
            error instanceof RuntimeRecoveryStoppedError
              ? error.reason
              : windowsCredentialFailure && credentialRetry !== 'pending'
                ? 'credential-recovery-required'
                : credentialRetryFailed || (launchBlocked && !options.discover)
                  ? 'startup-not-retryable'
                  : undefined
          if (stopReason) stopped = true
          if (candidate) options.discard?.(candidate)
          candidate?.close()
          const unavailable =
            !controller.signal.aborted &&
            error instanceof Error &&
            /(?:403|ENOENT|ECONNREFUSED|original desktop backend)/.test(error.message)
          const canceled = controller.signal.aborted && controller.signal.reason !== deadlineReached
          if (canceled || !finishExpired()) publishFailure(false, stopReason, unavailable)
        } finally {
          clearTimeout(timer)
          repairing = false
          pendingCandidate = undefined
          cancellation = undefined
          attempt = undefined
          schedule()
        }
        return state
      })
      return attempt
    }
  }
  return owner
}

/** The attached Runtime has started stopping and must be replaced, never reused. */
export class RuntimeStoppingError extends Error {
  constructor() {
    super('The Runtime is shutting down and cannot be reused.')
    this.name = 'RuntimeStoppingError'
  }
}

/** Refresh only attachment authority; never replay a command or bypass a live controller. */
export async function waitForDesktopRuntimeControl(
  client: DesktopRuntimeClient,
  signal: AbortSignal
): Promise<void> {
  signal.throwIfAborted()
  if (client.runtimeInfo().controlReason === 'runtime-stopping') throw new RuntimeStoppingError()
  while (client.runtimeInfo().controlReason === 'operation-pending') {
    await delay(100, undefined, { signal })
    await abortable(client.refreshControl(), signal)
    if (client.runtimeInfo().controlReason === 'runtime-stopping') throw new RuntimeStoppingError()
  }
  signal.throwIfAborted()
}

function abortable<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const aborted = (): void => reject(new Error('Desktop reconnect canceled.'))
    signal.addEventListener('abort', aborted, { once: true })
    if (signal.aborted) aborted()
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', aborted))
  })
}
