import { TeamApiError } from '../../shared/team'
import type { TeamAccountOwner } from './team-account-owner'

const STREAM_RECONNECT_SCHEDULE_MS = [2_000, 5_000, 15_000, 30_000, 60_000] as const
const STREAM_FORBIDDEN_SCHEDULE_MS = [30_000, 60_000, 120_000, 300_000] as const
const STREAM_ROTATE_RECONNECT_MS = 1_000

const ACCOUNT_BLOCKING_ERROR_CODES = new Set([
  'unauthorized',
  'seat-required',
  'org-inactive',
  'license-inactive',
  'account-disabled',
  'device-limit'
])

const jitteredDelay = (baseMs: number, random: () => number): number => {
  const factor = 0.9 + random() * 0.2
  return Math.max(500, Math.round(baseMs * factor))
}

const isAbortOrCancelled = (error: unknown): boolean =>
  (error instanceof TeamApiError && error.code === 'cancelled') ||
  (error instanceof Error && error.name === 'AbortError')

const isUnsupportedStreamError = (error: unknown): boolean =>
  error instanceof TeamApiError && (error.status === 404 || error.status === 405)

const isNotificationsDisabledError = (error: unknown): boolean =>
  error instanceof TeamApiError && error.status === 503 && error.reason === 'NOTIFICATIONS_DISABLED'

const isAccountBlockingError = (error: unknown): boolean =>
  error instanceof TeamApiError && ACCOUNT_BLOCKING_ERROR_CODES.has(error.code)

const isResourceForbiddenError = (error: unknown): boolean =>
  error instanceof TeamApiError && error.status === 403 && !isAccountBlockingError(error)

class StreamCooldownDeferredError extends Error {
  constructor(readonly waitMs: number) {
    super('Stream request deferred by active cooldown.')
  }
}

export type TeamNotificationStreamControllerOptions<Session> = Readonly<{
  team: Pick<TeamAccountOwner, 'teamNotifications'>
  now: () => number
  random: () => number
  getScopeKey: (session: Session) => string
  canConnect: (session: Session) => boolean
  getSessionSignal: () => AbortSignal | undefined
  onReady: (hadPriorReady: boolean) => void
  onSync: () => void
  onDisconnected: (info: { wasConnected: boolean }) => void
  onDisabled: () => void
  onForbidden: () => void
  onTerminalAuthError: (error: unknown) => boolean
}>

export class TeamNotificationStreamController<Session> {
  private readonly options: TeamNotificationStreamControllerOptions<Session>
  private controller: AbortController | undefined
  private reconnectTimer: ReturnType<typeof setTimeout> | undefined
  private connected = false
  private unsupported = false
  private everReady = false
  private backoffStep = 0
  private ownerScopeKey: string | undefined
  private retryAfterUntilMs = 0
  private forbiddenUntilMs = 0
  private forbiddenStep = 0
  private reportedForbidden = false

  constructor(options: TeamNotificationStreamControllerOptions<Session>) {
    this.options = options
  }

  get isConnected(): boolean {
    return this.connected
  }

  // Stops the active stream and cancels pending reconnect timers while preserving persistent
  // rate-limit and 403 cooldown deadlines across suspend/resume or temporary disconnects.
  stop(): void {
    this.clearReconnectTimer()
    this.connected = false
    if (this.controller) {
      this.controller.abort()
      this.controller = undefined
    }
  }

  // Full reset on terminal logout, account switch, or disposal.
  reset(): void {
    this.stop()
    this.unsupported = false
    this.everReady = false
    this.backoffStep = 0
    this.ownerScopeKey = undefined
    this.retryAfterUntilMs = 0
    this.forbiddenUntilMs = 0
    this.forbiddenStep = 0
    this.reportedForbidden = false
  }

  ensureConnected(session: Session): void {
    const scopeKey = this.options.getScopeKey(session)
    if (this.ownerScopeKey !== undefined && this.ownerScopeKey !== scopeKey) {
      this.reset()
    }
    this.ownerScopeKey = scopeKey
    if (
      !this.options.canConnect(session) ||
      this.unsupported ||
      this.controller ||
      this.reconnectTimer !== undefined
    ) {
      return
    }

    const earliestAt = Math.max(this.retryAfterUntilMs, this.forbiddenUntilMs)
    const remainingMs = earliestAt - this.options.now()
    if (remainingMs > 0) {
      this.scheduleReconnect(session, remainingMs)
      return
    }

    const controller = new AbortController()
    this.controller = controller
    const sessionSignal = this.options.getSessionSignal()
    const streamSignal = sessionSignal
      ? AbortSignal.any([sessionSignal, controller.signal])
      : controller.signal

    let reachedReady = false
    const hadPriorReady = this.everReady

    void (async () => {
      try {
        await this.options.team.teamNotifications(async (api, serverUrl, token) => {
          if (
            this.controller !== controller ||
            streamSignal.aborted ||
            !this.options.canConnect(session)
          ) {
            throw new TeamApiError('cancelled', 'Stream aborted.')
          }
          const activeWaitMs =
            Math.max(this.retryAfterUntilMs, this.forbiddenUntilMs) - this.options.now()
          if (activeWaitMs > 0) {
            throw new StreamCooldownDeferredError(activeWaitMs)
          }
          if (typeof api.streamTeamNotifications !== 'function') {
            this.unsupported = true
            return
          }
          await api.streamTeamNotifications(
            serverUrl,
            token,
            {
              onReady: () => {
                if (!this.options.canConnect(session) || this.controller !== controller) return
                reachedReady = true
                this.connected = true
                this.everReady = true
                this.backoffStep = 0
                this.forbiddenStep = 0
                this.forbiddenUntilMs = 0
                this.reportedForbidden = false
                if (this.options.now() >= this.retryAfterUntilMs) {
                  this.retryAfterUntilMs = 0
                }
                this.options.onReady(hadPriorReady)
              },
              onSync: () => {
                if (!this.options.canConnect(session) || this.controller !== controller) return
                this.options.onSync()
              }
            },
            streamSignal
          )
        }, streamSignal)

        if (!this.options.canConnect(session) || this.controller !== controller) return
        const wasConnected = this.connected
        this.controller = undefined
        this.connected = false
        if (this.unsupported) return
        this.options.onDisconnected({ wasConnected })
        const delayMs = reachedReady
          ? jitteredDelay(STREAM_ROTATE_RECONNECT_MS, this.options.random)
          : jitteredDelay(this.nextBackoffMs(), this.options.random)
        this.scheduleReconnect(session, this.clampDelayToDeadlines(delayMs))
      } catch (error) {
        if (this.controller !== controller) {
          return
        }
        const wasConnected = this.connected
        this.controller = undefined
        this.connected = false
        if (
          streamSignal.aborted ||
          !this.options.canConnect(session) ||
          isAbortOrCancelled(error)
        ) {
          return
        }
        if (error instanceof StreamCooldownDeferredError) {
          this.options.onDisconnected({ wasConnected })
          this.scheduleReconnect(session, this.clampDelayToDeadlines(error.waitMs))
          return
        }
        if (isUnsupportedStreamError(error)) {
          this.unsupported = true
          this.options.onDisconnected({ wasConnected })
          return
        }
        if (isNotificationsDisabledError(error)) {
          this.options.onDisabled()
          return
        }
        if (isAccountBlockingError(error)) {
          if (this.options.onTerminalAuthError(error)) return
        }
        if (isResourceForbiddenError(error)) {
          const forbiddenDelayMs = jitteredDelay(this.nextForbiddenBackoffMs(), this.options.random)
          this.ownerScopeKey = scopeKey
          this.forbiddenUntilMs = Math.max(
            this.forbiddenUntilMs,
            this.options.now() + forbiddenDelayMs
          )
          this.options.onDisconnected({ wasConnected })
          if (!this.reportedForbidden) {
            this.reportedForbidden = true
            this.options.onForbidden()
          }
          this.scheduleReconnect(session, this.clampDelayToDeadlines(forbiddenDelayMs))
          return
        }
        this.options.onDisconnected({ wasConnected })
        const retryAfterMs = error instanceof TeamApiError ? error.retryAfterMs : undefined
        let delayMs: number
        if (retryAfterMs !== undefined && Number.isFinite(retryAfterMs) && retryAfterMs > 0) {
          delayMs = Math.round(retryAfterMs + this.options.random() * 2_000)
          this.ownerScopeKey = scopeKey
          this.retryAfterUntilMs = Math.max(this.retryAfterUntilMs, this.options.now() + delayMs)
        } else {
          delayMs = jitteredDelay(this.nextBackoffMs(), this.options.random)
        }
        this.scheduleReconnect(session, this.clampDelayToDeadlines(delayMs))
      }
    })()
  }

  private clampDelayToDeadlines(delayMs: number): number {
    const earliestAt = Math.max(this.retryAfterUntilMs, this.forbiddenUntilMs)
    return Math.max(delayMs, earliestAt - this.options.now())
  }

  private nextBackoffMs(): number {
    const delayMs =
      STREAM_RECONNECT_SCHEDULE_MS[
        Math.min(this.backoffStep, STREAM_RECONNECT_SCHEDULE_MS.length - 1)
      ]
    this.backoffStep = Math.min(this.backoffStep + 1, STREAM_RECONNECT_SCHEDULE_MS.length - 1)
    return delayMs
  }

  private nextForbiddenBackoffMs(): number {
    const delayMs =
      STREAM_FORBIDDEN_SCHEDULE_MS[
        Math.min(this.forbiddenStep, STREAM_FORBIDDEN_SCHEDULE_MS.length - 1)
      ]
    this.forbiddenStep = Math.min(this.forbiddenStep + 1, STREAM_FORBIDDEN_SCHEDULE_MS.length - 1)
    return delayMs
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== undefined) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = undefined
    }
  }

  private scheduleReconnect(session: Session, delayMs: number): void {
    this.clearReconnectTimer()
    if (!this.options.canConnect(session) || this.unsupported) return
    this.reconnectTimer = setTimeout(
      () => {
        this.reconnectTimer = undefined
        this.ensureConnected(session)
      },
      Math.max(0, Math.round(delayMs))
    )
  }
}
