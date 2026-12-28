/** Desktop attachment state, independent of database startup and persisted business state. */
export type DesktopRuntimeRecoveryState = Readonly<{
  phase: 'connected' | 'disconnected' | 'reconnecting' | 'reconciling' | 'unavailable'
  epoch: number
  /** Attached service identity; available before renderer snapshot reconciliation. */
  generation?: string
  closing: boolean
  shutdownProgress?: boolean
  reason?:
    | 'connection-lost'
    | 'process-exited'
    | 'crash-limit'
    | 'recovery-timeout'
    | 'service-stopped'
    | 'credential-recovery-required'
    | 'startup-not-retryable'
  /** Safe lifecycle metadata only: never credentials, environment, or research content. */
  diagnostics?: string
  /** Set only after a new generation has passed the full synchronization barrier. */
  restartedGeneration?: string
}>

export class DesktopRuntimeDisconnectedError extends Error {
  readonly code = 'desktop-runtime-disconnected'
  constructor(message = 'The local service connection was lost.', options?: ErrorOptions) {
    super(message, options)
    this.name = 'DesktopRuntimeDisconnectedError'
  }
}

/** The connection changed before this operation was submitted. No side effect was admitted. */
export class DesktopRuntimeWriteNotSubmittedError extends Error {
  readonly code = 'desktop-runtime-not-submitted'
  constructor(
    message = 'The connection changed before the operation was submitted.',
    options?: ErrorOptions
  ) {
    super(message, options)
    this.name = 'DesktopRuntimeWriteNotSubmittedError'
  }
}

/** Classifies connection failures without relying on user-visible message text. */
export function isDesktopRuntimeConnectionError(
  error: unknown
): error is Readonly<{ code: 'desktop-runtime-disconnected' | 'desktop-runtime-not-submitted' }> {
  if (!error || typeof error !== 'object') return false
  // A save/business failure may wrap a connection failure as its cause. Its own classification
  // must remain visible; suppress only errors explicitly owned by the connection boundary.
  return (
    'code' in error &&
    (error.code === 'desktop-runtime-disconnected' ||
      error.code === 'desktop-runtime-not-submitted')
  )
}

/** The terminal recovery notice offers a full Desktop restart. */
export function isDesktopRuntimeRecoveryFailed({
  phase,
  reason
}: DesktopRuntimeRecoveryState): boolean {
  if (phase !== 'disconnected' && phase !== 'unavailable') return false
  return (
    reason === 'credential-recovery-required' ||
    reason === 'startup-not-retryable' ||
    reason === 'crash-limit' ||
    reason === 'recovery-timeout'
  )
}

export const DESKTOP_RUNTIME_RECOVERY_CHANNELS = {
  getState: 'desktop-runtime:get-state',
  reconnect: 'desktop-runtime:reconnect',
  quit: 'desktop-runtime:quit',
  quitAndReopen: 'desktop-runtime:quit-and-reopen',
  reconciled: 'desktop-runtime:reconciled',
  stateChanged: 'desktop-runtime:state-changed'
} as const
