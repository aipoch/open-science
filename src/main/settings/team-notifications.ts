import { isReservedSkillName } from '@aipoch/skills'
import { TeamApiError, normalizeTeamServerUrl, type TeamView } from '../../shared/team'
import { buildTeamConnectionKey } from '../../shared/team-cases'
import {
  EMPTY_TEAM_NOTIFICATION_SNAPSHOT,
  type TeamAnnouncementDetailResult,
  type TeamAnnouncementListResponse,
  type TeamAnnouncementMarkReadResult,
  type TeamAnnouncementSummary,
  type TeamNotificationNotice,
  type TeamNotificationSnapshot,
  type TeamNotificationStatus,
  type TeamSkillChangeItem
} from '../../shared/team-notifications'
import {
  isNewerTeamSkillVersion,
  teamSkillReceiptSchema,
  teamSkillResponses,
  type TeamSkillLookup,
  type TeamSkillReceipt
} from '../../shared/team-skills'
import type { DesktopActivityState } from '../resource-diagnostics/activity'
import type { SkillCatalogModule } from '../skills/catalog'
import { readSkillSource, sameTeamSkillSource } from '../team-skills/package'
import { lookupTeamSkills } from '../team-skills/service'
import type { TeamAccountOwner } from './team-account-owner'

const FOREGROUND_INTERVAL_MS = 10_000
const BACKGROUND_INTERVAL_MS = 30_000
const STREAM_CONNECTED_POLL_INTERVAL_MS = 10 * 60_000
const UNSUPPORTED_PROBE_INTERVAL_MS = 30 * 60_000
const BACKOFF_SCHEDULE_MS = [30_000, 60_000, 120_000, 300_000] as const
const STREAM_RECONNECT_SCHEDULE_MS = [2_000, 5_000, 15_000, 30_000, 60_000] as const
const STREAM_ROTATE_RECONNECT_MS = 1_000
const COALESCE_DELAY_MS = 150
const STREAM_COALESCE_DELAY_MS = 80
const UNREACHABLE_RECOVER_THROTTLE_MS = 15_000
const MAX_EXPIRY_TIMER_MS = 24 * 60 * 60_000
const MIN_EXPIRY_TIMER_MS = 1_000
const ANNOUNCEMENT_PAGE_LIMIT = 20

const BLOCKING_ERROR_CODES = new Set([
  'seat-required',
  'org-inactive',
  'license-inactive',
  'account-disabled'
])

type SessionIdentity = Readonly<{
  scopeKey: string
  connectionKey: string
  serverUrl: string
  orgId: string
  accountId: string
}>

type MatchedLocalSkill = Readonly<{
  localSkillId: string
  skillName: string
  displayName: string
  receipt: TeamSkillReceipt
}>

export type TeamNotificationSyncOptions = Readonly<{
  team: Pick<
    TeamAccountOwner,
    'getView' | 'getConnectionGeneration' | 'teamNotifications' | 'teamSkill'
  >
  skills: Pick<SkillCatalogModule, 'organizationLocalSkills'>
  getDesktopActivity: () => DesktopActivityState
  subscribeDesktopActivity: (
    listener: (state: DesktopActivityState, previous: DesktopActivityState) => void
  ) => () => void
  onChanged: (snapshot: TeamNotificationSnapshot) => void
  onAuthBlocked?: () => void
  onRecoverUnreachable?: () => void
  now?: () => number
  random?: () => number
}>

const jittered = (baseMs: number, random: () => number): number => {
  const factor = 0.9 + random() * 0.2
  return Math.max(500, Math.round(baseMs * factor))
}

const isAbortOrCancelled = (error: unknown): boolean =>
  (error instanceof TeamApiError && error.code === 'cancelled') ||
  (error instanceof Error && error.name === 'AbortError')

const isUnsupportedSyncError = (error: unknown): boolean =>
  error instanceof TeamApiError && (error.status === 404 || error.status === 405)

const isAnnouncementNotFound = (error: unknown): boolean =>
  error instanceof TeamApiError &&
  (error.status === 404 || error.reason === 'ANNOUNCEMENT_NOT_FOUND')

const isAnnouncementListChanged = (error: unknown): boolean =>
  error instanceof TeamApiError &&
  error.status === 409 &&
  error.reason === 'ANNOUNCEMENT_LIST_CHANGED'

const isNotificationsDisabledError = (error: unknown): boolean =>
  error instanceof TeamApiError && error.status === 503 && error.reason === 'NOTIFICATIONS_DISABLED'

const parseIsoMs = (iso: string | null | undefined): number | undefined => {
  if (!iso) return undefined
  const ms = Date.parse(iso)
  return Number.isFinite(ms) ? ms : undefined
}

const buildSkillDedupeKey = (
  kind: 'update' | 'removed',
  skillId: string,
  latestVersion?: string
): string => `${kind}:${skillId}:${latestVersion ?? 'removed'}`

export class TeamNotificationSyncService {
  private readonly team: TeamNotificationSyncOptions['team']
  private readonly skills: TeamNotificationSyncOptions['skills']
  private readonly getDesktopActivity: TeamNotificationSyncOptions['getDesktopActivity']
  private readonly onChanged: TeamNotificationSyncOptions['onChanged']
  private readonly onAuthBlocked?: () => void
  private readonly onRecoverUnreachable?: () => void
  private readonly now: () => number
  private readonly random: () => number
  private readonly unsubscribeActivity: () => void

  private disposed = false
  private snapshotRevision = 0
  private serverClockOffsetMs = 0
  private session: SessionIdentity | undefined
  private status: TeamNotificationStatus = 'idle'
  private syncing = false
  private syncError = false
  private lastSyncedAt: string | undefined
  private skillsEnabled = false

  private knownAnnouncementRevision: string | undefined
  private knownSkillsRevision: string | undefined
  private knownSyncEtag: string | undefined
  private announcements: TeamAnnouncementSummary[] = []
  private unreadAnnouncementCount = 0
  private nextExpiryAt: string | null = null
  private nextCursor: string | null = null
  private loadingMoreAnnouncements = false
  private skillChanges: TeamSkillChangeItem[] = []
  private readonly seenSkillChangeKeys = new Set<string>()
  private readonly knownImportantAnnouncementIds = new Set<string>()
  private readonly knownNotifiedSkillKeys = new Set<string>()
  private announcementBaselineEstablished = false
  private announcementBaselineFloorMs: number | undefined
  private skillBaselineEstablished = false
  private noticeSequence = 0
  private latestNotice: TeamNotificationNotice | undefined

  private backoffStep = 0
  private localCatalogSeq = 0
  private announcementMutationSeq = 0
  private forceAnnouncementRefresh = false
  private forceSkillRefresh = false
  private rerunPending = false
  private localSkillCheckInFlight = false
  private localSkillRecheckPending = false
  private activeSyncPromise: Promise<void> | undefined

  private sessionController: AbortController | undefined
  private activeController: AbortController | undefined
  private streamController: AbortController | undefined
  private streamConnected = false
  private streamUnsupported = false
  private streamEverReady = false
  private streamBackoffStep = 0
  private lastUnreachableProbeAt = 0
  private pollTimer: ReturnType<typeof setTimeout> | undefined
  private coalesceTimer: ReturnType<typeof setTimeout> | undefined
  private expiryTimer: ReturnType<typeof setTimeout> | undefined
  private streamReconnectTimer: ReturnType<typeof setTimeout> | undefined

  private snapshot: TeamNotificationSnapshot = EMPTY_TEAM_NOTIFICATION_SNAPSHOT

  constructor(options: TeamNotificationSyncOptions) {
    this.team = options.team
    this.skills = options.skills
    this.getDesktopActivity = options.getDesktopActivity
    this.onChanged = options.onChanged
    this.onAuthBlocked = options.onAuthBlocked
    this.onRecoverUnreachable = options.onRecoverUnreachable
    this.now = options.now ?? Date.now
    this.random = options.random ?? Math.random
    this.unsubscribeActivity = options.subscribeDesktopActivity((next, previous) => {
      this.handleDesktopActivityChanged(next, previous)
    })
    if (this.resolveSession(this.team.getView())) {
      this.handleTeamViewChanged()
    }
  }

  getSnapshot(): TeamNotificationSnapshot {
    return this.snapshot
  }

  handleTeamViewChanged(): void {
    if (this.disposed) return
    const nextSession = this.resolveSession(this.team.getView())
    if (nextSession?.scopeKey === this.session?.scopeKey) return

    this.resetForSession(nextSession)
    if (nextSession) {
      // Async first sync on login / restored login without blocking startup or model calls.
      this.scheduleCoalescedSync(0)
    }
  }

  handleLocalSkillsChanged(): void {
    if (this.disposed) return
    this.localCatalogSeq += 1
    if (!this.session || this.status !== 'ready' || !this.skillsEnabled) return
    this.forceSkillRefresh = true
    if (this.syncing) {
      this.rerunPending = true
      return
    }
    if (this.localSkillCheckInFlight) {
      this.localSkillRecheckPending = true
      return
    }
    void this.recheckLocalSkillsOnly()
  }

  notifyOnline(): void {
    if (this.disposed || this.getDesktopActivity().suspended) return
    if (!this.session) {
      this.handleTeamViewChanged()
      if (!this.session) {
        this.maybeRecoverUnreachable()
      }
      return
    }
    this.scheduleCoalescedSync(COALESCE_DELAY_MS)
  }

  async refresh(): Promise<TeamNotificationSnapshot> {
    if (this.disposed) return this.snapshot
    const activeSession = this.resolveSession(this.team.getView())
    if (activeSession?.scopeKey !== this.session?.scopeKey) {
      this.resetForSession(activeSession)
    }
    if (!this.session) return this.snapshot
    this.forceAnnouncementRefresh = true
    this.forceSkillRefresh = true
    this.clearPollTimer()
    this.clearCoalesceTimer()
    if (this.syncing || this.localSkillCheckInFlight) {
      this.rerunPending = true
      if (this.activeSyncPromise) {
        await this.activeSyncPromise
      }
      if (!this.disposed && this.session && !this.syncing && this.rerunPending) {
        await this.runSyncCycle()
      } else if (this.activeSyncPromise) {
        await this.activeSyncPromise
      }
      return this.snapshot
    }
    await this.runSyncCycle()
    return this.snapshot
  }

  async loadMoreAnnouncements(): Promise<TeamNotificationSnapshot> {
    const active = this.session
    if (
      this.disposed ||
      !active ||
      this.status !== 'ready' ||
      !this.nextCursor ||
      this.loadingMoreAnnouncements
    ) {
      return this.snapshot
    }
    const cursor = this.nextCursor
    const signal = this.sessionController?.signal
    const startMutationSeq = this.announcementMutationSeq
    this.loadingMoreAnnouncements = true
    this.emitSnapshot()
    try {
      const page = await this.team.teamNotifications(
        (api, serverUrl, token) =>
          api.listTeamAnnouncements(
            serverUrl,
            token,
            { limit: ANNOUNCEMENT_PAGE_LIMIT, cursor },
            signal
          ),
        signal
      )
      if (!this.isSameSession(active)) return this.snapshot
      if (
        this.announcementMutationSeq !== startMutationSeq ||
        (this.knownAnnouncementRevision !== undefined &&
          this.knownAnnouncementRevision !== page.announcement_revision)
      ) {
        this.forceAnnouncementRefresh = true
        this.scheduleCoalescedSync(0)
        return this.snapshot
      }
      const existingIds = new Set(this.announcements.map((item) => item.id))
      const merged = [...this.announcements]
      for (const item of page.items) {
        this.knownImportantAnnouncementIds.add(item.id)
        if (!existingIds.has(item.id)) {
          existingIds.add(item.id)
          merged.push(item)
        }
      }
      this.announcements = merged
      this.unreadAnnouncementCount = page.unread_count
      this.nextExpiryAt = page.next_expiry_at
      this.nextCursor = page.next_cursor
      this.knownAnnouncementRevision = page.announcement_revision
      this.scheduleExpiryTimer(page.server_time, page.next_expiry_at)
      this.syncError = false
    } catch (error) {
      if (!this.isSameSession(active) || isAbortOrCancelled(error)) return this.snapshot
      if (isAnnouncementListChanged(error)) {
        this.nextCursor = null
        this.forceAnnouncementRefresh = true
        this.loadingMoreAnnouncements = false
        this.emitSnapshot()
        if (this.syncing) {
          this.rerunPending = true
        } else {
          await this.refreshAnnouncementsOnly(active)
        }
        return this.snapshot
      }
      if (isNotificationsDisabledError(error)) {
        this.enterDisabledState('disabled')
        return this.snapshot
      }
      if (this.handleTerminalAuthError(error)) return this.snapshot
      this.syncError = true
    } finally {
      if (this.isSameSession(active)) {
        this.loadingMoreAnnouncements = false
        this.emitSnapshot()
      }
    }
    return this.snapshot
  }

  async getAnnouncementDetail(id: string): Promise<TeamAnnouncementDetailResult> {
    const active = this.session
    const signal = this.sessionController?.signal
    if (this.disposed || !active || this.status !== 'ready') {
      return { ok: false, code: 'session-changed' }
    }
    try {
      const announcement = await this.team.teamNotifications(
        (api, serverUrl, token) => api.getTeamAnnouncement(serverUrl, token, id, signal),
        signal
      )
      if (!this.isSameSession(active)) {
        return { ok: false, code: 'session-changed' }
      }
      return { ok: true, announcement }
    } catch (error) {
      if (!this.isSameSession(active) || isAbortOrCancelled(error)) {
        return { ok: false, code: 'session-changed' }
      }
      if (isAnnouncementNotFound(error)) {
        this.removeAnnouncementLocally(id)
        this.forceAnnouncementRefresh = true
        this.scheduleCoalescedSync(0)
        return { ok: false, code: 'not-found' }
      }
      if (isNotificationsDisabledError(error)) {
        this.enterDisabledState('disabled')
        return { ok: false, code: 'unavailable' }
      }
      if (this.handleTerminalAuthError(error)) {
        return { ok: false, code: 'session-changed' }
      }
      return {
        ok: false,
        code: 'unavailable',
        message: error instanceof Error ? error.message : undefined
      }
    }
  }

  async markAnnouncementRead(id: string): Promise<TeamAnnouncementMarkReadResult> {
    const active = this.session
    const signal = this.sessionController?.signal
    if (this.disposed || !active || this.status !== 'ready') {
      return { ok: false, code: 'session-changed' }
    }
    try {
      const result = await this.team.teamNotifications(
        (api, serverUrl, token) => api.markTeamAnnouncementRead(serverUrl, token, id, signal),
        signal
      )
      if (!this.isSameSession(active)) {
        return { ok: false, code: 'session-changed' }
      }
      this.announcementMutationSeq += 1
      let decremented = false
      this.announcements = this.announcements.map((item) => {
        if (item.id !== id) return item
        if (!item.read_at) decremented = true
        return { ...item, read_at: result.read_at }
      })
      if (decremented) {
        this.unreadAnnouncementCount = Math.max(0, this.unreadAnnouncementCount - 1)
      }
      this.emitSnapshot()
      this.forceAnnouncementRefresh = true
      this.scheduleCoalescedSync(0)
      return { ok: true, id: result.id, readAt: result.read_at }
    } catch (error) {
      if (!this.isSameSession(active) || isAbortOrCancelled(error)) {
        return { ok: false, code: 'session-changed' }
      }
      if (isAnnouncementNotFound(error)) {
        this.removeAnnouncementLocally(id)
        this.forceAnnouncementRefresh = true
        this.scheduleCoalescedSync(0)
        return { ok: false, code: 'not-found' }
      }
      if (isNotificationsDisabledError(error)) {
        this.enterDisabledState('disabled')
        return { ok: false, code: 'unavailable' }
      }
      if (this.handleTerminalAuthError(error)) {
        return { ok: false, code: 'session-changed' }
      }
      return {
        ok: false,
        code: 'unavailable',
        message: error instanceof Error ? error.message : undefined
      }
    }
  }

  acknowledgeSkillChanges(keys: readonly string[]): TeamNotificationSnapshot {
    if (this.disposed || !this.session || keys.length === 0) return this.snapshot
    let changed = false
    for (const key of keys) {
      if (typeof key === 'string' && key && !this.seenSkillChangeKeys.has(key)) {
        this.seenSkillChangeKeys.add(key)
        changed = true
      }
    }
    if (changed) {
      this.emitSnapshot()
    }
    return this.snapshot
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.unsubscribeActivity()
    this.resetForSession(undefined, false)
  }

  private resolveSession(view: TeamView): SessionIdentity | undefined {
    if (view.state !== 'authenticated' || !view.serverUrl || !view.orgId || !view.accountId) {
      return undefined
    }
    const connectionKey = buildTeamConnectionKey(view)
    const generation = this.team.getConnectionGeneration()
    return {
      scopeKey: `${connectionKey}#${generation}`,
      connectionKey,
      serverUrl: view.serverUrl,
      orgId: view.orgId,
      accountId: view.accountId
    }
  }

  private isSameSession(target: SessionIdentity): boolean {
    return !this.disposed && this.session?.scopeKey === target.scopeKey
  }

  private resetForSession(next: SessionIdentity | undefined, emit = true): void {
    this.stopSyncStream()
    this.activeController?.abort()
    this.activeController = undefined
    this.sessionController?.abort()
    this.sessionController = next ? new AbortController() : undefined
    this.clearPollTimer()
    this.clearCoalesceTimer()
    this.clearExpiryTimer()

    this.session = next
    this.serverClockOffsetMs = 0
    this.status = 'idle'
    this.syncing = false
    this.syncError = false
    this.lastSyncedAt = undefined
    this.skillsEnabled = false
    this.knownAnnouncementRevision = undefined
    this.knownSkillsRevision = undefined
    this.knownSyncEtag = undefined
    this.streamUnsupported = false
    this.streamEverReady = false
    this.streamBackoffStep = 0
    this.announcements = []
    this.unreadAnnouncementCount = 0
    this.nextExpiryAt = null
    this.nextCursor = null
    this.loadingMoreAnnouncements = false
    this.skillChanges = []
    this.seenSkillChangeKeys.clear()
    this.knownImportantAnnouncementIds.clear()
    this.knownNotifiedSkillKeys.clear()
    this.announcementBaselineEstablished = false
    this.announcementBaselineFloorMs = undefined
    this.skillBaselineEstablished = false
    this.latestNotice = undefined
    this.backoffStep = 0
    this.forceAnnouncementRefresh = false
    this.forceSkillRefresh = false
    this.rerunPending = false
    this.localSkillCheckInFlight = false
    this.localSkillRecheckPending = false
    this.activeSyncPromise = undefined

    if (emit) {
      this.emitSnapshot()
    }
  }

  private handleDesktopActivityChanged(
    next: DesktopActivityState,
    previous: DesktopActivityState
  ): void {
    if (this.disposed) return
    if (next.suspended) {
      this.stopSyncStream()
      this.clearPollTimer()
      this.clearCoalesceTimer()
      return
    }
    const resumed = previous.suspended && !next.suspended
    const enteredForeground = !previous.foreground && next.foreground
    if (!this.session) {
      if (resumed || enteredForeground) {
        this.handleTeamViewChanged()
        if (!this.session) {
          this.maybeRecoverUnreachable()
        }
      }
      return
    }
    if (resumed || enteredForeground) {
      if (this.status === 'disabled' || this.status === 'unsupported') {
        if (resumed && !this.syncing) {
          this.scheduleNextPoll()
        }
        return
      }
      if (this.status === 'ready') {
        this.ensureSyncStream(this.session)
      }
      this.scheduleCoalescedSync(COALESCE_DELAY_MS)
      return
    }
    if (previous.foreground && !next.foreground && !this.syncing && this.status === 'ready') {
      this.scheduleNextPoll()
    }
  }

  private maybeRecoverUnreachable(): void {
    if (this.disposed || this.session || !this.onRecoverUnreachable) return
    if (this.team.getView().state !== 'unreachable') return
    const now = this.now()
    if (
      this.lastUnreachableProbeAt > 0 &&
      now - this.lastUnreachableProbeAt < UNREACHABLE_RECOVER_THROTTLE_MS
    ) {
      return
    }
    this.lastUnreachableProbeAt = now
    this.onRecoverUnreachable()
  }

  private scheduleCoalescedSync(delayMs: number): void {
    if (this.disposed || !this.session) return
    if (this.getDesktopActivity().suspended) return
    if (this.syncing || this.localSkillCheckInFlight) {
      this.rerunPending = true
      return
    }
    this.clearCoalesceTimer()
    this.coalesceTimer = setTimeout(() => {
      this.coalesceTimer = undefined
      if (this.disposed || !this.session || this.getDesktopActivity().suspended) return
      void this.runSyncCycle()
    }, delayMs)
  }

  private scheduleNextPoll(overrideDelayMs?: number): void {
    this.clearPollTimer()
    if (this.disposed || !this.session || this.getDesktopActivity().suspended) return
    const delayMs =
      overrideDelayMs ??
      (this.status === 'disabled' || this.status === 'unsupported'
        ? jittered(UNSUPPORTED_PROBE_INTERVAL_MS, this.random)
        : this.status === 'ready' && this.streamConnected
          ? jittered(STREAM_CONNECTED_POLL_INTERVAL_MS, this.random)
          : jittered(
              this.getDesktopActivity().foreground
                ? FOREGROUND_INTERVAL_MS
                : BACKGROUND_INTERVAL_MS,
              this.random
            ))
    this.pollTimer = setTimeout(() => {
      this.pollTimer = undefined
      if (this.disposed || !this.session || this.getDesktopActivity().suspended) return
      void this.runSyncCycle()
    }, delayMs)
  }

  private recordServerTime(serverTimeIso: string): number | undefined {
    const serverMs = parseIsoMs(serverTimeIso)
    if (serverMs !== undefined) {
      this.serverClockOffsetMs = serverMs - this.now()
    }
    return serverMs
  }

  private estimatedServerNowMs(): number {
    return this.now() + this.serverClockOffsetMs
  }

  private scheduleExpiryTimer(serverTimeIso: string, nextExpiryIso: string | null): void {
    this.clearExpiryTimer()
    const serverMs = this.recordServerTime(serverTimeIso)
    if (this.disposed || !this.session || !nextExpiryIso) return
    const expiryMs = parseIsoMs(nextExpiryIso)
    if (serverMs === undefined || expiryMs === undefined) return
    const remainingMs = expiryMs - serverMs
    if (remainingMs > MAX_EXPIRY_TIMER_MS) return
    const delayMs =
      remainingMs <= 0 ? MIN_EXPIRY_TIMER_MS : Math.max(MIN_EXPIRY_TIMER_MS, remainingMs + 250)
    this.expiryTimer = setTimeout(() => {
      this.expiryTimer = undefined
      this.handleExpiryReached()
    }, delayMs)
  }

  private handleExpiryReached(): void {
    if (this.disposed || !this.session || this.status !== 'ready') return
    const nowServerMs = this.estimatedServerNowMs()
    let expiredCount = 0
    let expiredUnreadCount = 0
    this.announcements = this.announcements.filter((item) => {
      const expMs = parseIsoMs(item.expires_at)
      if (expMs !== undefined && expMs <= nowServerMs) {
        expiredCount += 1
        if (!item.read_at) expiredUnreadCount += 1
        return false
      }
      return true
    })
    if (expiredCount > 0) {
      this.announcementMutationSeq += 1
      this.unreadAnnouncementCount = Math.max(0, this.unreadAnnouncementCount - expiredUnreadCount)
      this.emitSnapshot()
    }
    this.forceAnnouncementRefresh = true
    this.scheduleCoalescedSync(0)
  }

  private async runSyncCycle(): Promise<void> {
    const active = this.session
    if (this.disposed || !active || this.syncing || this.getDesktopActivity().suspended) return
    if (this.localSkillCheckInFlight) {
      this.rerunPending = true
      return
    }

    const cyclePromise = this.executeSyncCycle(active)
    this.activeSyncPromise = cyclePromise
    try {
      await cyclePromise
    } finally {
      if (this.activeSyncPromise === cyclePromise) {
        this.activeSyncPromise = undefined
      }
    }
  }

  private async executeSyncCycle(active: SessionIdentity): Promise<void> {
    this.clearPollTimer()
    this.syncing = true
    this.rerunPending = false
    const controller = new AbortController()
    this.activeController = controller
    const cycleSignal = this.sessionController
      ? AbortSignal.any([this.sessionController.signal, controller.signal])
      : controller.signal
    this.emitSnapshot()

    let nextDelayOverride: number | undefined
    try {
      const canUseEtag =
        Boolean(this.knownSyncEtag) &&
        this.status === 'ready' &&
        !this.forceAnnouncementRefresh &&
        !this.forceSkillRefresh &&
        this.announcementBaselineEstablished &&
        (!this.skillsEnabled || this.skillBaselineEstablished)

      const conditional = await this.team.teamNotifications(async (api, serverUrl, token) => {
        if (typeof api.syncTeamNotificationsConditional === 'function') {
          return api.syncTeamNotificationsConditional(serverUrl, token, {
            ...(canUseEtag && this.knownSyncEtag ? { ifNoneMatch: this.knownSyncEtag } : {}),
            signal: cycleSignal
          })
        }
        const legacySync = await api.syncTeamNotifications(serverUrl, token, cycleSignal)
        return { notModified: false as const, sync: legacySync }
      }, cycleSignal)
      if (!this.isSameSession(active)) return

      if (conditional.etag) {
        this.knownSyncEtag = conditional.etag
      }

      if (conditional.notModified) {
        const expMs = parseIsoMs(this.nextExpiryAt)
        const expiryCrossed = expMs !== undefined && this.estimatedServerNowMs() >= expMs
        if (expiryCrossed) {
          const result = await this.fetchFirstAnnouncementPage(active, cycleSignal)
          if (!this.isSameSession(active)) return
          if (!result.ok) {
            if (result.terminal) return
            this.syncError = true
            nextDelayOverride = this.computeFailureDelay(result.retryAfterMs)
          } else {
            this.syncError = false
            this.backoffStep = 0
            this.evaluateNotices({
              evaluateAnnouncements: !result.skipped,
              evaluateSkills: false
            })
          }
        } else {
          this.syncError = false
          this.backoffStep = 0
        }
        return
      }

      const sync = conditional.sync

      if (!sync.enabled) {
        this.enterDisabledState('disabled')
        return
      }

      this.recordServerTime(sync.server_time)
      const wasReady = this.status === 'ready'
      const prevSkillsEnabled = this.skillsEnabled
      this.status = 'ready'
      this.skillsEnabled = sync.skills_enabled
      if (!sync.skills_enabled) {
        this.skillChanges = []
        this.knownSkillsRevision = undefined
        this.seenSkillChangeKeys.clear()
        this.knownNotifiedSkillKeys.clear()
        this.skillBaselineEstablished = false
      } else if (wasReady && !prevSkillsEnabled) {
        this.forceSkillRefresh = true
      }

      const expiryCrossed = (() => {
        const expMs = parseIsoMs(this.nextExpiryAt)
        const srvMs = parseIsoMs(sync.server_time)
        return expMs !== undefined && srvMs !== undefined && srvMs >= expMs
      })()

      const shouldFetchAnnouncements =
        !this.announcementBaselineEstablished ||
        this.knownAnnouncementRevision === undefined ||
        this.knownAnnouncementRevision !== sync.announcement_revision ||
        this.forceAnnouncementRefresh ||
        expiryCrossed

      const shouldCheckSkills =
        sync.skills_enabled &&
        (!this.skillBaselineEstablished ||
          this.knownSkillsRevision === undefined ||
          this.knownSkillsRevision !== sync.skills_revision ||
          this.forceSkillRefresh)

      let announcementsOk = true
      let announcementsSkipped = false
      let skillsOk = true
      let skillsSkipped = false
      let retryAfterMs: number | undefined

      if (shouldFetchAnnouncements) {
        const result = await this.fetchFirstAnnouncementPage(active, cycleSignal)
        if (!this.isSameSession(active)) return
        announcementsOk = result.ok
        announcementsSkipped = Boolean(result.skipped)
        if (result.retryAfterMs !== undefined) retryAfterMs = result.retryAfterMs
        if (result.terminal) return
      }

      if (shouldCheckSkills) {
        const result = await this.checkLocalSkills(active, sync.skills_revision, cycleSignal)
        if (!this.isSameSession(active)) return
        skillsOk = result.ok
        skillsSkipped = Boolean(result.skipped)
        if (result.retryAfterMs !== undefined) {
          retryAfterMs =
            retryAfterMs !== undefined
              ? Math.max(retryAfterMs, result.retryAfterMs)
              : result.retryAfterMs
        }
        if (result.terminal) return
      }

      if (announcementsOk && skillsOk) {
        this.syncError = false
        this.backoffStep = 0
        this.lastSyncedAt = sync.server_time
        this.evaluateNotices({
          evaluateAnnouncements: shouldFetchAnnouncements && !announcementsSkipped,
          evaluateSkills: shouldCheckSkills && !skillsSkipped
        })
      } else {
        this.syncError = true
        nextDelayOverride = this.computeFailureDelay(retryAfterMs)
      }
    } catch (error) {
      if (!this.isSameSession(active) || isAbortOrCancelled(error)) return
      if (isUnsupportedSyncError(error)) {
        this.enterDisabledState('unsupported')
        return
      }
      if (this.handleTerminalAuthError(error)) return

      this.syncError = true
      const retryAfter = error instanceof TeamApiError ? error.retryAfterMs : undefined
      nextDelayOverride = this.computeFailureDelay(retryAfter)
    } finally {
      if (this.activeController === controller) {
        this.activeController = undefined
      }
      if (this.isSameSession(active)) {
        this.syncing = false
        if (this.status === 'ready' && !this.getDesktopActivity().suspended) {
          this.ensureSyncStream(active)
        }
        this.emitSnapshot()
        if (this.rerunPending && (this.status === 'ready' || this.status === 'idle')) {
          this.rerunPending = false
          this.scheduleCoalescedSync(COALESCE_DELAY_MS)
        } else {
          this.scheduleNextPoll(nextDelayOverride)
        }
      }
    }
  }

  private async fetchFirstAnnouncementPage(
    active: SessionIdentity,
    signal: AbortSignal
  ): Promise<{ ok: boolean; skipped?: boolean; retryAfterMs?: number; terminal?: boolean }> {
    const startMutationSeq = this.announcementMutationSeq
    try {
      const page: TeamAnnouncementListResponse = await this.team.teamNotifications(
        (api, serverUrl, token) =>
          api.listTeamAnnouncements(serverUrl, token, { limit: ANNOUNCEMENT_PAGE_LIMIT }, signal),
        signal
      )
      if (!this.isSameSession(active)) return { ok: false, terminal: true }
      if (this.announcementMutationSeq !== startMutationSeq) {
        this.rerunPending = true
        this.forceAnnouncementRefresh = true
        return { ok: true, skipped: true }
      }
      this.announcementMutationSeq += 1
      this.announcements = [...page.items]
      this.unreadAnnouncementCount = page.unread_count
      this.nextExpiryAt = page.next_expiry_at
      this.nextCursor = page.next_cursor
      this.knownAnnouncementRevision = page.announcement_revision
      this.forceAnnouncementRefresh = false
      this.scheduleExpiryTimer(page.server_time, page.next_expiry_at)
      return { ok: true }
    } catch (error) {
      if (!this.isSameSession(active) || isAbortOrCancelled(error)) {
        return { ok: false, terminal: true }
      }
      if (isNotificationsDisabledError(error)) {
        this.enterDisabledState('disabled')
        return { ok: false, terminal: true }
      }
      if (this.handleTerminalAuthError(error)) {
        return { ok: false, terminal: true }
      }
      return {
        ok: false,
        retryAfterMs: error instanceof TeamApiError ? error.retryAfterMs : undefined
      }
    }
  }

  private async refreshAnnouncementsOnly(active: SessionIdentity): Promise<void> {
    const signal = this.sessionController?.signal
    if (!signal || signal.aborted) return
    await this.fetchFirstAnnouncementPage(active, signal)
    if (this.isSameSession(active)) {
      this.emitSnapshot()
    }
  }

  private async recheckLocalSkillsOnly(): Promise<void> {
    const active = this.session
    const signal = this.sessionController?.signal
    if (
      this.disposed ||
      !active ||
      !signal ||
      signal.aborted ||
      this.status !== 'ready' ||
      !this.skillsEnabled
    ) {
      return
    }
    if (this.localSkillCheckInFlight || this.syncing) {
      if (this.syncing) {
        this.forceSkillRefresh = true
        this.rerunPending = true
      } else {
        this.localSkillRecheckPending = true
      }
      return
    }
    this.localSkillCheckInFlight = true
    const checkPromise = (async () => {
      const res = await this.checkLocalSkills(active, this.knownSkillsRevision, signal)
      if (!this.isSameSession(active)) return
      if (res.skipped) {
        this.localSkillRecheckPending = true
        return
      }
      if (res.ok) {
        this.evaluateNotices({
          evaluateAnnouncements: false,
          evaluateSkills: true
        })
      }
      this.emitSnapshot()
    })()
    this.activeSyncPromise = checkPromise
    try {
      await checkPromise
    } finally {
      if (this.activeSyncPromise === checkPromise) {
        this.activeSyncPromise = undefined
      }
      this.localSkillCheckInFlight = false
      if (this.isSameSession(active)) {
        if (this.localSkillRecheckPending) {
          this.localSkillRecheckPending = false
          void this.recheckLocalSkillsOnly()
        } else if (this.rerunPending) {
          this.rerunPending = false
          this.scheduleCoalescedSync(0)
        }
      }
    }
  }

  private async checkLocalSkills(
    active: SessionIdentity,
    targetRevision: string | undefined,
    signal: AbortSignal
  ): Promise<{ ok: boolean; skipped?: boolean; retryAfterMs?: number; terminal?: boolean }> {
    const startCatalogSeq = this.localCatalogSeq
    try {
      const matched = await this.readMatchedLocalTeamSkills(active.serverUrl, active.orgId)
      if (!this.isSameSession(active) || signal.aborted) return { ok: false, terminal: true }
      if (this.localCatalogSeq !== startCatalogSeq) {
        this.forceSkillRefresh = true
        this.rerunPending = true
        return { ok: true, skipped: true }
      }

      // No matching local team receipts -> empty result, never call POST /api/skills/lookup.
      if (matched.length === 0) {
        this.skillChanges = []
        this.pruneSeenSkillKeys([])
        if (targetRevision !== undefined) {
          this.knownSkillsRevision = targetRevision
        }
        this.forceSkillRefresh = false
        return { ok: true }
      }

      const ids = matched.map((entry) => entry.receipt.skillId)
      const remoteMap: Map<string, TeamSkillLookup> = await lookupTeamSkills(ids, async (batch) => {
        const raw = await this.team.teamSkill({ kind: 'lookup', ids: batch }, signal)
        const parsed = teamSkillResponses.lookup.safeParse(raw)
        if (!parsed.success) {
          throw new TeamApiError('invalid-response', 'The team skill lookup response is invalid.')
        }
        return parsed.data.items
      })

      if (!this.isSameSession(active) || signal.aborted) return { ok: false, terminal: true }
      if (this.localCatalogSeq !== startCatalogSeq) {
        // Local skill catalog changed mid-flight: discard stale result and recheck.
        this.forceSkillRefresh = true
        this.rerunPending = true
        return { ok: true, skipped: true }
      }

      const nextChanges: TeamSkillChangeItem[] = []
      const seenSkillIds = new Set<string>()
      for (const entry of matched) {
        if (seenSkillIds.has(entry.receipt.skillId)) continue
        seenSkillIds.add(entry.receipt.skillId)
        const remote = remoteMap.get(entry.receipt.skillId)
        if (!remote) {
          nextChanges.push({
            kind: 'removed',
            dedupeKey: buildSkillDedupeKey('removed', entry.receipt.skillId),
            skillId: entry.receipt.skillId,
            localSkillId: entry.localSkillId,
            skillName: entry.skillName,
            displayName: entry.displayName,
            installedVersion: entry.receipt.version
          })
        } else if (isNewerTeamSkillVersion(remote.version, entry.receipt.version)) {
          nextChanges.push({
            kind: 'update',
            dedupeKey: buildSkillDedupeKey('update', entry.receipt.skillId, remote.version),
            skillId: entry.receipt.skillId,
            localSkillId: entry.localSkillId,
            skillName: remote.skill_name || entry.skillName,
            displayName: remote.display_name || entry.displayName,
            installedVersion: entry.receipt.version,
            latestVersion: remote.version,
            changelog: remote.changelog || undefined,
            updatedAt: remote.updated_at || undefined
          })
        }
      }

      this.skillChanges = nextChanges
      this.pruneSeenSkillKeys(nextChanges)
      if (targetRevision !== undefined) {
        this.knownSkillsRevision = targetRevision
      }
      this.forceSkillRefresh = false
      return { ok: true }
    } catch (error) {
      if (!this.isSameSession(active) || isAbortOrCancelled(error)) {
        return { ok: false, terminal: true }
      }
      if (this.handleTerminalAuthError(error)) {
        return { ok: false, terminal: true }
      }
      // On partial batch failure, storage unavailable, or network error:
      // never fabricate removed items and never advance knownSkillsRevision.
      return {
        ok: false,
        retryAfterMs: error instanceof TeamApiError ? error.retryAfterMs : undefined
      }
    }
  }

  private async readMatchedLocalTeamSkills(
    serverUrl: string,
    orgId: string
  ): Promise<MatchedLocalSkill[]> {
    const expectedServer = normalizeTeamServerUrl(serverUrl)
    const entries = await this.skills.organizationLocalSkills()
    const bySkillId = new Map<string, MatchedLocalSkill>()
    for (const entry of entries) {
      if (
        !entry.available ||
        entry.skill.source === 'featured' ||
        isReservedSkillName(entry.skill.name)
      ) {
        continue
      }
      const marker = await readSkillSource(entry.skill)
      if (marker.marketplace !== undefined) continue
      const parsed = teamSkillReceiptSchema.safeParse(marker.lab)
      if (!parsed.success) continue
      const receipt = parsed.data
      if (
        receipt.id !== entry.skill.name.toLowerCase() ||
        !sameTeamSkillSource(receipt, {
          serverUrl: expectedServer,
          orgId,
          skillId: receipt.skillId
        })
      ) {
        continue
      }
      const candidate: MatchedLocalSkill = {
        localSkillId: entry.skill.id,
        skillName: entry.skill.name,
        displayName: entry.skill.displayName || entry.skill.name,
        receipt
      }
      const existing = bySkillId.get(receipt.skillId)
      if (!existing || isNewerTeamSkillVersion(receipt.version, existing.receipt.version)) {
        bySkillId.set(receipt.skillId, candidate)
      }
    }
    return [...bySkillId.values()]
  }

  private pruneSeenSkillKeys(current: readonly TeamSkillChangeItem[]): void {
    const activeKeys = new Set(current.map((item) => item.dedupeKey))
    for (const key of [...this.seenSkillChangeKeys]) {
      if (!activeKeys.has(key)) this.seenSkillChangeKeys.delete(key)
    }
  }

  private evaluateNotices(scope: {
    evaluateAnnouncements: boolean
    evaluateSkills: boolean
  }): void {
    const newImportant: TeamAnnouncementSummary[] = []
    const newSkillUploads: TeamAnnouncementSummary[] = []
    const newCaseShares: TeamAnnouncementSummary[] = []
    if (scope.evaluateAnnouncements) {
      const currentNotifiable = this.announcements.filter((item) => {
        if (item.read_at) return false
        const kind = item.kind ?? 'announcement'
        if (kind === 'skill_uploaded' || kind === 'case_shared') return true
        return item.priority === 'important'
      })
      if (!this.announcementBaselineEstablished) {
        for (const item of this.announcements) {
          this.knownImportantAnnouncementIds.add(item.id)
        }
        if (this.nextCursor !== null && this.announcements.length > 0) {
          const lastItem = this.announcements[this.announcements.length - 1]
          this.announcementBaselineFloorMs = parseIsoMs(lastItem?.published_at)
        } else {
          this.announcementBaselineFloorMs = undefined
        }
        this.announcementBaselineEstablished = true
      } else {
        const fresh: TeamAnnouncementSummary[] = []
        for (const item of currentNotifiable) {
          if (this.knownImportantAnnouncementIds.has(item.id)) continue
          this.knownImportantAnnouncementIds.add(item.id)
          const pubMs = parseIsoMs(item.published_at)
          if (
            this.announcementBaselineFloorMs !== undefined &&
            pubMs !== undefined &&
            pubMs <= this.announcementBaselineFloorMs
          ) {
            continue
          }
          fresh.push(item)
        }
        for (const item of fresh) {
          const kind = item.kind ?? 'announcement'
          if (kind === 'skill_uploaded') {
            newSkillUploads.push(item)
          } else if (kind === 'case_shared') {
            newCaseShares.push(item)
          } else {
            newImportant.push(item)
          }
        }
      }
    }

    let newSkills: TeamSkillChangeItem[] = []
    if (scope.evaluateSkills && this.skillsEnabled) {
      if (!this.skillBaselineEstablished) {
        for (const change of this.skillChanges) {
          this.knownNotifiedSkillKeys.add(change.dedupeKey)
        }
        this.skillBaselineEstablished = true
      } else {
        newSkills = this.skillChanges.filter(
          (change) => !this.knownNotifiedSkillKeys.has(change.dedupeKey)
        )
        for (const change of this.skillChanges) {
          this.knownNotifiedSkillKeys.add(change.dedupeKey)
        }
      }
    }

    const newSkillUpdates = newSkills.filter((item) => item.kind === 'update')
    const newSkillRemoved = newSkills.filter((item) => item.kind === 'removed')

    if (
      newImportant.length === 0 &&
      newSkillUploads.length === 0 &&
      newCaseShares.length === 0 &&
      newSkills.length === 0
    ) {
      return
    }
    if (!this.session) return

    this.noticeSequence += 1
    this.latestNotice = {
      id: `${this.session.scopeKey}:${this.noticeSequence}`,
      connectionKey: this.session.connectionKey,
      importantAnnouncementCount: newImportant.length,
      newSkillCount: newSkillUploads.length,
      newCaseCount: newCaseShares.length,
      skillUpdateCount: newSkillUpdates.length,
      skillRemovedCount: newSkillRemoved.length,
      firstAnnouncementTitle: newImportant[0]?.title,
      firstNewSkillName: newSkillUploads[0]?.target_name ?? newSkillUploads[0]?.title,
      firstNewCaseName: newCaseShares[0]?.target_name ?? newCaseShares[0]?.title,
      firstSkillName: newSkills[0]?.displayName
    }
  }

  private removeAnnouncementLocally(id: string): void {
    let removedUnread = false
    const next = this.announcements.filter((item) => {
      if (item.id !== id) return true
      if (!item.read_at) removedUnread = true
      return false
    })
    if (next.length !== this.announcements.length) {
      this.announcementMutationSeq += 1
      this.announcements = next
      if (removedUnread) {
        this.unreadAnnouncementCount = Math.max(0, this.unreadAnnouncementCount - 1)
      }
      this.emitSnapshot()
    }
  }

  private enterDisabledState(nextStatus: 'disabled' | 'unsupported'): void {
    this.stopSyncStream()
    this.clearExpiryTimer()
    this.status = nextStatus
    this.syncError = false
    this.backoffStep = 0
    this.skillsEnabled = false
    this.knownAnnouncementRevision = undefined
    this.knownSkillsRevision = undefined
    this.knownSyncEtag = undefined
    this.announcements = []
    this.unreadAnnouncementCount = 0
    this.nextExpiryAt = null
    this.nextCursor = null
    this.loadingMoreAnnouncements = false
    this.skillChanges = []
    this.seenSkillChangeKeys.clear()
    this.knownImportantAnnouncementIds.clear()
    this.knownNotifiedSkillKeys.clear()
    this.announcementBaselineEstablished = false
    this.announcementBaselineFloorMs = undefined
    this.skillBaselineEstablished = false
    this.latestNotice = undefined
    this.emitSnapshot()
  }

  private handleTerminalAuthError(error: unknown): boolean {
    if (!(error instanceof TeamApiError)) return false
    if (
      error.code === 'unauthorized' ||
      BLOCKING_ERROR_CODES.has(error.code) ||
      error.status === 403
    ) {
      this.resetForSession(undefined)
      this.onAuthBlocked?.()
      return true
    }
    return false
  }

  private computeFailureDelay(retryAfterMs?: number): number {
    if (retryAfterMs !== undefined && Number.isFinite(retryAfterMs) && retryAfterMs > 0) {
      return Math.round(retryAfterMs + this.random() * 2_000)
    }
    const index = Math.min(this.backoffStep, BACKOFF_SCHEDULE_MS.length - 1)
    this.backoffStep = Math.min(this.backoffStep + 1, BACKOFF_SCHEDULE_MS.length - 1)
    return jittered(BACKOFF_SCHEDULE_MS[index], this.random)
  }

  private clearPollTimer(): void {
    if (this.pollTimer !== undefined) {
      clearTimeout(this.pollTimer)
      this.pollTimer = undefined
    }
  }

  private clearCoalesceTimer(): void {
    if (this.coalesceTimer !== undefined) {
      clearTimeout(this.coalesceTimer)
      this.coalesceTimer = undefined
    }
  }

  private clearExpiryTimer(): void {
    if (this.expiryTimer !== undefined) {
      clearTimeout(this.expiryTimer)
      this.expiryTimer = undefined
    }
  }

  private clearStreamReconnectTimer(): void {
    if (this.streamReconnectTimer !== undefined) {
      clearTimeout(this.streamReconnectTimer)
      this.streamReconnectTimer = undefined
    }
  }

  private stopSyncStream(): void {
    this.clearStreamReconnectTimer()
    this.streamConnected = false
    if (this.streamController) {
      this.streamController.abort()
      this.streamController = undefined
    }
  }

  private scheduleStreamReconnect(active: SessionIdentity, delayMs: number): void {
    this.clearStreamReconnectTimer()
    if (
      this.disposed ||
      !this.isSameSession(active) ||
      this.status !== 'ready' ||
      this.streamUnsupported ||
      this.getDesktopActivity().suspended
    ) {
      return
    }
    this.streamReconnectTimer = setTimeout(
      () => {
        this.streamReconnectTimer = undefined
        this.ensureSyncStream(active)
      },
      jittered(delayMs, this.random)
    )
  }

  private ensureSyncStream(active: SessionIdentity): void {
    if (
      this.disposed ||
      !this.isSameSession(active) ||
      this.status !== 'ready' ||
      this.streamUnsupported ||
      this.streamController ||
      this.streamReconnectTimer !== undefined ||
      this.getDesktopActivity().suspended
    ) {
      return
    }

    const controller = new AbortController()
    this.streamController = controller
    const streamSignal = this.sessionController
      ? AbortSignal.any([this.sessionController.signal, controller.signal])
      : controller.signal

    let reachedReady = false
    const hadPriorReady = this.streamEverReady

    void (async () => {
      try {
        await this.team.teamNotifications(async (api, serverUrl, token) => {
          if (typeof api.streamTeamNotifications !== 'function') {
            this.streamUnsupported = true
            return
          }
          await api.streamTeamNotifications(
            serverUrl,
            token,
            {
              onReady: () => {
                if (!this.isSameSession(active) || this.streamController !== controller) return
                reachedReady = true
                this.streamConnected = true
                this.streamEverReady = true
                this.streamBackoffStep = 0
                if (!this.syncing) {
                  this.scheduleNextPoll()
                }
                if (hadPriorReady) {
                  // Reconcile any state updates that may have occurred while the stream was reconnecting.
                  this.scheduleCoalescedSync(STREAM_COALESCE_DELAY_MS)
                }
              },
              onSync: () => {
                if (!this.isSameSession(active) || this.streamController !== controller) return
                this.scheduleCoalescedSync(STREAM_COALESCE_DELAY_MS)
              }
            },
            streamSignal
          )
        }, streamSignal)

        if (!this.isSameSession(active) || this.streamController !== controller) return
        this.streamController = undefined
        this.streamConnected = false
        if (this.streamUnsupported || this.status !== 'ready') return
        if (!this.syncing) {
          this.scheduleNextPoll()
        }
        const delayMs = reachedReady
          ? STREAM_ROTATE_RECONNECT_MS
          : STREAM_RECONNECT_SCHEDULE_MS[
              Math.min(this.streamBackoffStep, STREAM_RECONNECT_SCHEDULE_MS.length - 1)
            ]
        if (!reachedReady) {
          this.streamBackoffStep = Math.min(
            this.streamBackoffStep + 1,
            STREAM_RECONNECT_SCHEDULE_MS.length - 1
          )
        }
        this.scheduleStreamReconnect(active, delayMs)
      } catch (error) {
        if (this.streamController === controller) {
          this.streamController = undefined
          this.streamConnected = false
        }
        if (!this.isSameSession(active) || isAbortOrCancelled(error)) return
        if (isUnsupportedSyncError(error)) {
          this.streamUnsupported = true
          if (!this.syncing) this.scheduleNextPoll()
          return
        }
        if (isNotificationsDisabledError(error)) {
          this.enterDisabledState('disabled')
          return
        }
        if (this.handleTerminalAuthError(error)) return
        if (!this.syncing) {
          this.scheduleNextPoll()
        }
        const delayMs =
          STREAM_RECONNECT_SCHEDULE_MS[
            Math.min(this.streamBackoffStep, STREAM_RECONNECT_SCHEDULE_MS.length - 1)
          ]
        this.streamBackoffStep = Math.min(
          this.streamBackoffStep + 1,
          STREAM_RECONNECT_SCHEDULE_MS.length - 1
        )
        this.scheduleStreamReconnect(active, delayMs)
      }
    })()
  }

  private emitSnapshot(): void {
    this.snapshotRevision += 1
    const revision = this.snapshotRevision
    const unseenKeys = this.skillChanges
      .map((item) => item.dedupeKey)
      .filter((key) => !this.seenSkillChangeKeys.has(key))
    this.snapshot = !this.session
      ? {
          ...EMPTY_TEAM_NOTIFICATION_SNAPSHOT,
          revision
        }
      : {
          revision,
          status: this.status,
          connectionKey: this.session.connectionKey,
          serverUrl: this.session.serverUrl,
          orgId: this.session.orgId,
          accountId: this.session.accountId,
          syncing: this.syncing,
          syncError: this.syncError,
          ...(this.lastSyncedAt ? { lastSyncedAt: this.lastSyncedAt } : {}),
          ...(this.knownAnnouncementRevision !== undefined
            ? { announcementRevision: this.knownAnnouncementRevision }
            : {}),
          skillsEnabled: this.skillsEnabled,
          announcements: this.announcements,
          unreadAnnouncementCount: this.unreadAnnouncementCount,
          hasMoreAnnouncements: Boolean(this.nextCursor),
          loadingMoreAnnouncements: this.loadingMoreAnnouncements,
          skillChanges: this.skillChanges,
          unseenSkillChangeKeys: unseenKeys,
          hasBadgeDot:
            this.status === 'ready' && (this.unreadAnnouncementCount > 0 || unseenKeys.length > 0),
          ...(this.latestNotice ? { notice: this.latestNotice } : {})
        }
    this.onChanged(this.snapshot)
  }
}
