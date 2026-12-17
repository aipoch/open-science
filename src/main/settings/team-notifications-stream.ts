import { TeamApiError } from '../../shared/team'
import type { TeamAccountOwner } from './team-account-owner'

const STREAM_RECONNECT_SCHEDULE_MS = [2_000, 5_000, 15_000, 30_000, 60_000] as const
const STREAM_ROTATE_RECONNECT_MS = 1_000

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

export type TeamNotificationStreamControllerOptions<Session> = Readonly<{
  team: Pick<TeamAccountOwner, 'teamNotifications'>
  random: () => number
  canConnect: (session: Session) => boolean
  getSessionSignal: () => AbortSignal | undefined
  onReady: (hadPriorReady: boolean) => void
  onSync: () => void
  onDisconnected: (info: { wasConnected: boolean }) => void
  onDisabled: () => void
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

  constructor(options: TeamNotificationStreamControllerOptions<Session>) {
    this.options = options
  }

  get isConnected(): boolean {
    return this.connected
  }

  stop(): void {
    this.clearReconnectTimer()
    this.connected = false
    if (this.controller) {
      this.controller.abort()
      this.controller = undefined
    }
  }

  reset(): void {
    this.stop()
    this.unsupported = false
    this.everReady = false
    this.backoffStep = 0
  }

  ensureConnected(session: Session): void {
    if (
      !this.options.canConnect(session) ||
      this.unsupported ||
      this.controller ||
      this.reconnectTimer !== undefined
    ) {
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
        this.scheduleReconnect(session, delayMs)
      } catch (error) {
        const wasConnected = this.controller === controller && this.connected
        if (this.controller === controller) {
          this.controller = undefined
          this.connected = false
        }
        if (!this.options.canConnect(session) || isAbortOrCancelled(error)) return
        if (isUnsupportedStreamError(error)) {
          this.unsupported = true
          this.options.onDisconnected({ wasConnected })
          return
        }
        if (isNotificationsDisabledError(error)) {
          this.options.onDisabled()
          return
        }
        if (this.options.onTerminalAuthError(error)) return
        this.options.onDisconnected({ wasConnected })
        const retryAfterMs = error instanceof TeamApiError ? error.retryAfterMs : undefined
        const delayMs =
          retryAfterMs !== undefined && Number.isFinite(retryAfterMs) && retryAfterMs > 0
            ? Math.round(retryAfterMs + this.options.random() * 2_000)
            : jitteredDelay(this.nextBackoffMs(), this.options.random)
        this.scheduleReconnect(session, delayMs)
      }
    })()
  }

  private nextBackoffMs(): number {
    const delayMs =
      STREAM_RECONNECT_SCHEDULE_MS[
        Math.min(this.backoffStep, STREAM_RECONNECT_SCHEDULE_MS.length - 1)
      ]
    this.backoffStep = Math.min(this.backoffStep + 1, STREAM_RECONNECT_SCHEDULE_MS.length - 1)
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
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined
      this.ensureConnected(session)
    }, delayMs)
  }
}
