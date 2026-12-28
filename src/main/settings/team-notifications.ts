import { TeamApiError, type TeamView } from '../../shared/team'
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
import type { DesktopActivityState } from '../resource-diagnostics/activity'
import type { SkillCatalogModule } from '../skills/catalog'
import type { TeamAccountOwner } from './team-account-owner'
import { readMatchedLocalTeamSkills, resolveTeamSkillChanges } from './team-notifications-skills'
import { TeamNotificationStreamController } from './team-notifications-stream'

const FOREGROUND_INTERVAL_MS = 10_000
const BACKGROUND_INTERVAL_MS = 30_000
const STREAM_CONNECTED_POLL_INTERVAL_MS = 10 * 60_000
const UNSUPPORTED_PROBE_INTERVAL_MS = 30 * 60_000
const BACKOFF_SCHEDULE_MS = [30_000, 60_000, 120_000, 300_000] as const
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
  'account-disabled',
  'device-limit'
])

type SessionIdentity = Readonly<{
  scopeKey: string
  serverUrl: string
  orgId: string
  accountId: string
}>

type ResourceFetchResult = Readonly<{
  ok: boolean
  skipped?: boolean
  terminal?: boolean
  revisionMismatch?: boolean
  cooldownWaitMs?: number
  skillForbidden?: boolean
}>

type AuthBlockedCooldown = {
  scopeKey: string
  retryAtMs: number
  step: number
  recheckTriggered: boolean
  source: 'rest' | 'stream'
}

type RateLimitCooldown = {
  scopeKey: string
  retryAtMs: number
}

class CooldownDeferredError extends Error {
  constructor(readonly waitMs: number) {
    super('Request deferred by active cooldown.')
  }
}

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

const isAccountBlockingAuthError = (error: unknown): boolean =>
  error instanceof TeamApiError &&
  (error.code === 'unauthorized' || BLOCKING_ERROR_CODES.has(error.code))

const isResourceForbiddenError = (error: unknown): boolean =>
  error instanceof TeamApiError && error.status === 403 && !isAccountBlockingAuthError(error)

const parseIsoMs = (iso: string | null | undefined): number | undefined => {
  if (!iso) return undefined
  const ms = Date.parse(iso)
  return Number.isFinite(ms) ? ms : undefined
}

const isOlderNumericRevision = (candidate: string, current: string | undefined): boolean => {
  if (current === undefined) return false
  if (!/^\d+$/.test(candidate) || !/^\d+$/.test(current)) return false
  return BigInt(candidate) < BigInt(current)
}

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
  // Monotonic operation epoch bumped on session reset, entering disabled/unsupported, or REST 403
  // invalidation so stale in-flight async operations can never mutate newer state.
  private stateEpoch = 0
  private status: TeamNotificationStatus = 'idle'
  private syncing = false
  private syncError = false
  private lastSyncedAt: string | undefined
  private skillsEnabled = false

  // Committed sync progress. committedEtag is updated only after all required resources in a cycle
  // have been fully applied without failures or mid-flight skips.
  private knownAnnouncementRevision: string | undefined
  private knownSkillsRevision: string | undefined
  private committedEtag: string | undefined
  private announcements: TeamAnnouncementSummary[] = []
  private unreadAnnouncementCount = 0
  private nextExpiryAt: string | null = null
  private nextCursor: string | null = null
  private loadedExtraAnnouncementPages = false
  private loadingMoreAnnouncements = false
  private skillChanges: TeamSkillChangeItem[] = []
  private readonly seenSkillChangeKeys = new Set<string>()
  private readonly knownImportantAnnouncementIds = new Set<string>()
  private announcementBaselineEstablished = false
  private announcementBaselineFloorMs: number | undefined
  private skillBaselineEstablished = false
  private noticeSequence = 0
  private latestNotice: TeamNotificationNotice | undefined

  // Scheduling, refresh tracking, and persistent cooldown deadlines.
  private failureBackoff: { scopeKey: string; retryAtMs: number; step: number } | undefined
  private rateLimitCooldown: RateLimitCooldown | undefined
  private restForbiddenUntilMs = 0
  private restForbiddenStep = 0
  private skillForbiddenUntilMs = 0
  private skillForbiddenStep = 0
  private authRecheckTriggeredForForbidden = false
  private authBlockedCooldown: AuthBlockedCooldown | undefined
  private localCatalogSeq = 0
  private announcementMutationSeq = 0
  private refreshRequestSeq = 0
  private lastAttemptedRefreshSeq = 0
  private completedAnnouncementRefreshSeq = 0
  private completedSkillRefreshSeq = 0
  private announcementDirty = false
  private skillDirty = false
  private localCatalogDirty = false
  private rerunPending = false
  private lastCycleNeedsRerun = false
  private localSkillCheckInFlight = false
  private localSkillRecheckPending = false
  private activeLocalSkillCheck: Promise<void> | undefined
  private activeSyncPromise: Promise<void> | undefined

  private sessionController: AbortController | undefined
  private operationController: AbortController | undefined
  private activeController: AbortController | undefined
  private readonly stream: TeamNotificationStreamController<SessionIdentity>
  private lastUnreachableProbeAt = 0
  private pollTimer: ReturnType<typeof setTimeout> | undefined
  private pollScheduledAtMs = 0
  private coalesceTimer: ReturnType<typeof setTimeout> | undefined
  private coalesceScheduledAtMs = 0
  private expiryTimer: ReturnType<typeof setTimeout> | undefined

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
    this.stream = new TeamNotificationStreamController<SessionIdentity>({
      team: this.team,
      now: this.now,
      random: this.random,
      getScopeKey: (session) => session.scopeKey,
      canConnect: (session) =>
        !this.disposed &&
        this.isSameSession(session) &&
        this.status === 'ready' &&
        !this.getDesktopActivity().suspended,
      getSessionSignal: () => this.operationController?.signal ?? this.sessionController?.signal,
      onReady: () => {
        if (this.authBlockedCooldown?.source === 'stream') {
          this.authBlockedCooldown = undefined
        }
        if (!this.syncing && !this.syncError) {
          this.scheduleNextPoll()
        }
        // Run a lightweight conditional reconciliation on every ready event (both first connect
        // and reconnect) so changes arriving between initial REST sync and SSE subscription never
        // wait up to 10 minutes for the fallback poll.
        this.scheduleCoalescedSync(STREAM_COALESCE_DELAY_MS)
      },
      onSync: () => {
        this.scheduleCoalescedSync(STREAM_COALESCE_DELAY_MS)
      },
      onDisconnected: ({ wasConnected }) => {
        if (!this.syncing && !this.syncError && (wasConnected || this.pollTimer === undefined)) {
          this.scheduleNextPoll()
        }
      },
      onDisabled: () => {
        this.enterDisabledState('disabled')
      },
      onForbidden: () => {
        this.triggerBoundedForbiddenAuthCheck()
      },
      onTerminalAuthError: (error) => this.handleAuthError(error, 'stream')
    })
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
    const view = this.team.getView()
    const nextSession = this.resolveSession(view)
    this.reconcileScopeCooldowns(view, nextSession)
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
    this.localCatalogDirty = true
    if (this.getDesktopActivity().suspended) return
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
    const view = this.team.getView()
    const activeSession = this.resolveSession(view)
    this.reconcileScopeCooldowns(view, activeSession)
    if (activeSession?.scopeKey !== this.session?.scopeKey) {
      this.resetForSession(activeSession)
    }
    const active = this.session
    if (!active) return this.snapshot

    const startEpoch = this.stateEpoch
    const targetSeq = ++this.refreshRequestSeq
    this.announcementDirty = true
    this.skillDirty = true
    this.committedEtag = undefined
    this.clearPollTimer()
    this.clearCoalesceTimer()

    if (this.getDesktopActivity().suspended) {
      return this.snapshot
    }

    // Explicit Retry-After / 403 cooldown deadlines must still be honored even on manual refresh.
    const earliestAt = this.earliestSyncAtMs()
    if (earliestAt > this.now()) {
      this.scheduleSyncAt(earliestAt)
      return this.snapshot
    }

    const maxRefreshCycles = 5
    const maxWaitPasses = 5
    let cyclesRun = 0
    let waitPasses = 0

    while (cyclesRun < maxRefreshCycles) {
      if (this.syncing || this.localSkillCheckInFlight) {
        if (waitPasses >= maxWaitPasses) break
        waitPasses += 1
        this.rerunPending = true
        const inFlight = this.activeSyncPromise
        if (!inFlight) break
        await inFlight
        if (!this.isActiveEpoch(active, startEpoch)) {
          return this.snapshot
        }
        if (this.status === 'disabled' || this.status === 'unsupported') {
          return this.snapshot
        }
        if (!this.lastCycleNeedsRerun && this.isRefreshSatisfied(targetSeq)) {
          return this.snapshot
        }
        const nextEarliest = this.earliestSyncAtMs()
        if (nextEarliest > this.now()) {
          this.scheduleSyncAt(nextEarliest)
          return this.snapshot
        }
        if (this.syncError && this.lastAttemptedRefreshSeq >= targetSeq) {
          return this.snapshot
        }
        continue
      }

      if (!this.isActiveEpoch(active, startEpoch)) {
        return this.snapshot
      }
      if (!this.lastCycleNeedsRerun && this.isRefreshSatisfied(targetSeq)) {
        return this.snapshot
      }
      const nextEarliest = this.earliestSyncAtMs()
      if (nextEarliest > this.now()) {
        this.scheduleSyncAt(nextEarliest)
        return this.snapshot
      }

      this.clearCoalesceTimer()
      this.clearPollTimer()
      if (cyclesRun === 0) {
        this.loadedExtraAnnouncementPages = false
      }
      cyclesRun += 1
      await this.runSyncCycle('manual')

      if (!this.isActiveEpoch(active, startEpoch)) {
        return this.snapshot
      }
      if (this.status === 'disabled' || this.status === 'unsupported') {
        return this.snapshot
      }
      if (this.syncError) {
        return this.snapshot
      }
      const afterEarliest = this.earliestSyncAtMs()
      if (afterEarliest > this.now()) {
        this.scheduleSyncAt(afterEarliest)
        return this.snapshot
      }
      // Check whether the completed cycle still requires an immediate rerun (due to mid-flight
      // skips OR concurrent read/catalog mutations arriving after a resource finished) BEFORE
      // checking isRefreshSatisfied so stale completion sequences can never satisfy refresh().
      if (this.lastCycleNeedsRerun) {
        continue
      }
      if (this.isRefreshSatisfied(targetSeq)) {
        return this.snapshot
      }
      // Otherwise stop (e.g. revision mismatch or skill-scoped 403) without tight-looping.
      return this.snapshot
    }

    // If all bounded refresh attempts were exhausted due to continuous mid-flight conflicts,
    // surface syncError=true instead of silently returning a stale snapshot as succeeded, while
    // keeping a background coalesced retry armed.
    if (
      this.isActiveEpoch(active, startEpoch) &&
      this.status !== 'disabled' &&
      this.status !== 'unsupported' &&
      !this.isRefreshSatisfied(targetSeq) &&
      !this.syncError
    ) {
      this.syncError = true
      this.emitSnapshot()
      this.scheduleCoalescedSync(COALESCE_DELAY_MS)
    }
    return this.snapshot
  }

  async loadMoreAnnouncements(): Promise<TeamNotificationSnapshot> {
    const active = this.session
    const opEpoch = this.stateEpoch
    if (
      this.disposed ||
      !active ||
      this.status !== 'ready' ||
      !this.nextCursor ||
      this.loadingMoreAnnouncements
    ) {
      return this.snapshot
    }
    const earliestAt = this.earliestSyncAtMs()
    if (earliestAt > this.now()) {
      if (!this.syncing) {
        this.scheduleSyncAt(earliestAt)
      }
      return this.snapshot
    }
    const expiry = parseIsoMs(this.nextExpiryAt)
    if (expiry !== undefined && this.estimatedServerNowMs() >= expiry) {
      // The old cursor cannot be used while the replacement first page is pending.
      this.announcementDirty = true
      this.committedEtag = undefined
      this.scheduleCoalescedSync(0)
      return this.snapshot
    }
    const cursor = this.nextCursor
    const signal = this.operationController?.signal
    const startMutationSeq = this.announcementMutationSeq
    this.loadingMoreAnnouncements = true
    this.emitSnapshot()
    try {
      const page = await this.runRateLimitedNotificationRequest(
        active,
        opEpoch,
        signal,
        (api, serverUrl, token) =>
          api.listTeamAnnouncements(
            serverUrl,
            token,
            { limit: ANNOUNCEMENT_PAGE_LIMIT, cursor },
            signal
          )
      )
      if (!this.isActiveEpoch(active, opEpoch)) return this.snapshot
      if (
        this.announcementMutationSeq !== startMutationSeq ||
        (this.knownAnnouncementRevision !== undefined &&
          this.knownAnnouncementRevision !== page.announcement_revision)
      ) {
        this.announcementDirty = true
        this.committedEtag = undefined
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
      this.announcementMutationSeq += 1
      this.announcements = merged
      this.unreadAnnouncementCount = page.unread_count
      this.nextExpiryAt = page.next_expiry_at
      this.nextCursor = page.next_cursor
      this.loadedExtraAnnouncementPages = true
      this.knownAnnouncementRevision = page.announcement_revision
      this.scheduleExpiryTimer(page.server_time, page.next_expiry_at)
      this.syncError = false
    } catch (error) {
      if (!this.isActiveEpoch(active, opEpoch) || isAbortOrCancelled(error)) return this.snapshot
      if (error instanceof CooldownDeferredError) {
        if (!this.syncing) {
          this.scheduleNextPoll(error.waitMs)
        }
        return this.snapshot
      }
      if (isAnnouncementListChanged(error)) {
        this.nextCursor = null
        this.loadedExtraAnnouncementPages = false
        this.announcementDirty = true
        this.committedEtag = undefined
        this.loadingMoreAnnouncements = false
        this.emitSnapshot()
        if (this.syncing) {
          this.rerunPending = true
        } else {
          await this.refreshAnnouncementsOnly(active, opEpoch)
        }
        return this.snapshot
      }
      if (isNotificationsDisabledError(error)) {
        this.enterDisabledState('disabled')
        return this.snapshot
      }
      if (this.handleAuthError(error)) return this.snapshot
      this.syncError = true
      if (
        error instanceof TeamApiError &&
        error.retryAfterMs !== undefined &&
        error.retryAfterMs > 0
      ) {
        const delayMs = this.recordRateLimit(error.retryAfterMs)
        if (!this.syncing) {
          this.scheduleNextPoll(delayMs)
        }
      }
    } finally {
      if (this.isActiveEpoch(active, opEpoch)) {
        this.loadingMoreAnnouncements = false
        this.emitSnapshot()
      }
    }
    return this.snapshot
  }

  async getAnnouncementDetail(
    id: string,
    connectionKey: string
  ): Promise<TeamAnnouncementDetailResult> {
    const active = this.session
    const opEpoch = this.stateEpoch
    const signal = this.operationController?.signal
    if (!active || !this.canAccessSnapshot(connectionKey)) {
      return { ok: false, code: 'session-changed' }
    }
    if (this.earliestSyncAtMs() > this.now()) {
      return { ok: false, code: 'unavailable' }
    }
    try {
      const announcement = await this.runRateLimitedNotificationRequest(
        active,
        opEpoch,
        signal,
        (api, serverUrl, token) => api.getTeamAnnouncement(serverUrl, token, id, signal)
      )
      if (!this.isActiveEpoch(active, opEpoch)) {
        return { ok: false, code: 'session-changed' }
      }
      return { ok: true, announcement }
    } catch (error) {
      if (!this.isActiveEpoch(active, opEpoch) || isAbortOrCancelled(error)) {
        return { ok: false, code: 'session-changed' }
      }
      if (error instanceof CooldownDeferredError) {
        return { ok: false, code: 'unavailable' }
      }
      if (isAnnouncementNotFound(error)) {
        this.removeAnnouncementLocally(id)
        this.announcementDirty = true
        this.committedEtag = undefined
        this.scheduleCoalescedSync(0)
        return { ok: false, code: 'not-found' }
      }
      if (isNotificationsDisabledError(error)) {
        this.enterDisabledState('disabled')
        return { ok: false, code: 'unavailable' }
      }
      if (this.handleAuthError(error)) {
        return { ok: false, code: 'session-changed' }
      }
      if (
        error instanceof TeamApiError &&
        error.retryAfterMs !== undefined &&
        error.retryAfterMs > 0
      ) {
        const delayMs = this.recordRateLimit(error.retryAfterMs)
        if (!this.syncing) {
          this.scheduleNextPoll(delayMs)
        }
      }
      return {
        ok: false,
        code: 'unavailable',
        message: error instanceof Error ? error.message : undefined
      }
    }
  }

  async markAnnouncementRead(
    id: string,
    connectionKey: string
  ): Promise<TeamAnnouncementMarkReadResult> {
    const active = this.session
    const opEpoch = this.stateEpoch
    const signal = this.operationController?.signal
    if (!active || !this.canAccessSnapshot(connectionKey)) {
      return { ok: false, code: 'session-changed' }
    }
    if (this.earliestSyncAtMs() > this.now()) {
      return { ok: false, code: 'unavailable' }
    }
    try {
      const result = await this.runRateLimitedNotificationRequest(
        active,
        opEpoch,
        signal,
        (api, serverUrl, token) => api.markTeamAnnouncementRead(serverUrl, token, id, signal)
      )
      if (!this.isActiveEpoch(active, opEpoch)) {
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
      this.announcementDirty = true
      this.committedEtag = undefined
      this.scheduleCoalescedSync(0)
      return { ok: true, id: result.id, readAt: result.read_at }
    } catch (error) {
      if (!this.isActiveEpoch(active, opEpoch) || isAbortOrCancelled(error)) {
        return { ok: false, code: 'session-changed' }
      }
      if (error instanceof CooldownDeferredError) {
        return { ok: false, code: 'unavailable' }
      }
      if (isAnnouncementNotFound(error)) {
        this.removeAnnouncementLocally(id)
        this.announcementDirty = true
        this.committedEtag = undefined
        this.scheduleCoalescedSync(0)
        return { ok: false, code: 'not-found' }
      }
      if (isNotificationsDisabledError(error)) {
        this.enterDisabledState('disabled')
        return { ok: false, code: 'unavailable' }
      }
      if (this.handleAuthError(error)) {
        return { ok: false, code: 'session-changed' }
      }
      if (
        error instanceof TeamApiError &&
        error.retryAfterMs !== undefined &&
        error.retryAfterMs > 0
      ) {
        const delayMs = this.recordRateLimit(error.retryAfterMs)
        if (!this.syncing) {
          this.scheduleNextPoll(delayMs)
        }
      }
      return {
        ok: false,
        code: 'unavailable',
        message: error instanceof Error ? error.message : undefined
      }
    }
  }

  acknowledgeSkillChanges(
    keys: readonly string[],
    connectionKey: string
  ): TeamNotificationSnapshot {
    if (!this.canAccessSnapshot(connectionKey) || keys.length === 0) return this.snapshot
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
    this.authBlockedCooldown = undefined
    this.rateLimitCooldown = undefined
    this.failureBackoff = undefined
    this.stream.reset()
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
      serverUrl: view.serverUrl,
      orgId: view.orgId,
      accountId: view.accountId
    }
  }

  // Actions can arrive after a navigation prompt or an IPC delay, even after a new login.
  private canAccessSnapshot(connectionKey: string): boolean {
    return (
      !this.disposed &&
      this.status === 'ready' &&
      this.session?.scopeKey === connectionKey &&
      this.resolveSession(this.team.getView())?.scopeKey === connectionKey
    )
  }

  private isSameSession(target: SessionIdentity): boolean {
    return !this.disposed && this.session?.scopeKey === target.scopeKey
  }

  private isActiveEpoch(target: SessionIdentity, epoch: number): boolean {
    return this.isSameSession(target) && this.stateEpoch === epoch
  }

  private isRefreshSatisfied(targetSeq: number): boolean {
    if (this.completedAnnouncementRefreshSeq < targetSeq) return false
    if (this.announcementDirty) return false
    if (this.skillsEnabled) {
      if (this.completedSkillRefreshSeq < targetSeq) return false
      if (this.skillDirty || this.localCatalogDirty) return false
    }
    return true
  }

  private reconcileScopeCooldowns(view: TeamView, nextSession: SessionIdentity | undefined): void {
    // Clear per-scope REST and SSE cooldowns once TeamAccountOwner explicitly leaves authenticated
    // into a non-unreachable state (e.g. blocked / signedOut / expired) or authenticates a
    // different connection/generation. Preserve them across unreachable flaps and same-scopeKey
    // account rechecks.
    if (!nextSession) {
      if (view.state !== 'unreachable') {
        this.authBlockedCooldown = undefined
        this.rateLimitCooldown = undefined
        this.failureBackoff = undefined
        this.stream.reset()
      }
      return
    }
    if (this.failureBackoff && this.failureBackoff.scopeKey !== nextSession.scopeKey) {
      this.failureBackoff = undefined
    }
    if (this.session && this.session.scopeKey !== nextSession.scopeKey) {
      this.stream.reset()
    }
    if (this.authBlockedCooldown && this.authBlockedCooldown.scopeKey !== nextSession.scopeKey) {
      this.authBlockedCooldown = undefined
      this.stream.reset()
    }
    if (this.rateLimitCooldown && this.rateLimitCooldown.scopeKey !== nextSession.scopeKey) {
      this.rateLimitCooldown = undefined
      this.stream.reset()
    }
  }

  private activeRateLimitUntilMs(): number {
    if (!this.rateLimitCooldown || this.rateLimitCooldown.scopeKey !== this.session?.scopeKey) {
      return 0
    }
    return this.rateLimitCooldown.retryAtMs
  }

  private clearExpiredRateLimit(): void {
    if (this.rateLimitCooldown && this.now() >= this.rateLimitCooldown.retryAtMs) {
      this.rateLimitCooldown = undefined
    }
  }

  private earliestSyncAtMs(): number {
    const rateLimitUntilMs = this.activeRateLimitUntilMs()
    const authBlockUntilMs =
      this.authBlockedCooldown && this.authBlockedCooldown.scopeKey === this.session?.scopeKey
        ? this.authBlockedCooldown.retryAtMs
        : 0
    return Math.max(rateLimitUntilMs, this.restForbiddenUntilMs, authBlockUntilMs)
  }

  // Only automatic work waits for transient failures. Manual refresh still honors server limits.
  private earliestAutoSyncAtMs(): number {
    return Math.max(this.earliestSyncAtMs(), this.failureBackoff?.retryAtMs ?? 0)
  }

  private runRateLimitedNotificationRequest<T>(
    active: SessionIdentity,
    opEpoch: number,
    signal: AbortSignal | undefined,
    execute: (
      api: Parameters<Parameters<TeamNotificationSyncOptions['team']['teamNotifications']>[0]>[0],
      serverUrl: string,
      accessToken: string
    ) => Promise<T>
  ): Promise<T> {
    // Enforce epoch validity and active rate-limit/cooldown deadlines inside the teamNotifications
    // execute callback so post-401 token-refresh retries also honor any concurrent 429 deadline.
    return this.team.teamNotifications<T>(async (api, serverUrl, token) => {
      if (!this.isActiveEpoch(active, opEpoch) || signal?.aborted) {
        throw new TeamApiError('cancelled', 'The team notification request was cancelled.')
      }
      const waitMs = this.earliestSyncAtMs() - this.now()
      if (waitMs > 0) {
        throw new CooldownDeferredError(waitMs)
      }
      return execute(api, serverUrl, token)
    }, signal)
  }

  private clearRestForbiddenOnSuccess(): void {
    this.restForbiddenStep = 0
    this.restForbiddenUntilMs = 0
    this.skillForbiddenStep = 0
    this.skillForbiddenUntilMs = 0
    this.authRecheckTriggeredForForbidden = false
    if (this.authBlockedCooldown?.source === 'rest') {
      this.authBlockedCooldown = undefined
    }
  }

  private triggerBoundedForbiddenAuthCheck(): void {
    if (this.authRecheckTriggeredForForbidden) return
    this.authRecheckTriggeredForForbidden = true
    this.onAuthBlocked?.()
  }

  private resetForSession(next: SessionIdentity | undefined, emit = true): void {
    this.stateEpoch += 1
    // Stop active stream without erasing per-scope SSE cooldowns; reconcileScopeCooldowns() and
    // dispose() perform full stream.reset() on true logout, account switch, or disposal.
    this.stream.stop()
    this.activeController?.abort()
    this.activeController = undefined
    this.operationController?.abort()
    this.operationController = next ? new AbortController() : undefined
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
    this.committedEtag = undefined
    this.announcements = []
    this.unreadAnnouncementCount = 0
    this.nextExpiryAt = null
    this.nextCursor = null
    this.loadedExtraAnnouncementPages = false
    this.loadingMoreAnnouncements = false
    this.skillChanges = []
    this.seenSkillChangeKeys.clear()
    this.knownImportantAnnouncementIds.clear()
    this.announcementBaselineEstablished = false
    this.announcementBaselineFloorMs = undefined
    this.skillBaselineEstablished = false
    this.latestNotice = undefined
    if (next && this.rateLimitCooldown && this.rateLimitCooldown.scopeKey !== next.scopeKey) {
      this.rateLimitCooldown = undefined
    }
    this.restForbiddenUntilMs = 0
    this.restForbiddenStep = 0
    this.skillForbiddenUntilMs = 0
    this.skillForbiddenStep = 0
    this.authRecheckTriggeredForForbidden = false
    this.announcementDirty = false
    this.skillDirty = false
    this.localCatalogDirty = false
    this.rerunPending = false
    this.localSkillCheckInFlight = false
    this.localSkillRecheckPending = false
    this.activeLocalSkillCheck = undefined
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
      // Preserve persistent cooldown deadlines across suspend; only stop active stream and timers.
      this.stream.stop()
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
      if (this.status === 'ready' && !this.syncError) {
        this.stream.ensureConnected(this.session)
      }
      this.scheduleCoalescedSync(COALESCE_DELAY_MS)
      return
    }
    if (
      previous.foreground &&
      !next.foreground &&
      !this.syncing &&
      !this.syncError &&
      this.status === 'ready'
    ) {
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

  private scheduleSyncAt(targetAtMs: number): void {
    const delayMs = Math.max(0, targetAtMs - this.now())
    this.scheduleNextPoll(delayMs)
  }

  private scheduleCoalescedSync(delayMs: number): void {
    if (this.disposed || !this.session) return
    if (this.getDesktopActivity().suspended) return
    if (this.syncing || this.localSkillCheckInFlight) {
      this.rerunPending = true
      return
    }
    const clampedDelayMs = Math.max(
      0,
      Math.round(Math.max(delayMs, this.earliestAutoSyncAtMs() - this.now()))
    )
    const targetAtMs = this.now() + clampedDelayMs
    // Never replace an already-scheduled earlier coalesced sync (e.g. an 80ms SSE wakeup) with a
    // later timer.
    if (this.coalesceTimer !== undefined && this.coalesceScheduledAtMs <= targetAtMs) {
      return
    }
    this.clearCoalesceTimer()
    this.coalesceScheduledAtMs = targetAtMs
    this.coalesceTimer = setTimeout(() => {
      this.coalesceTimer = undefined
      this.coalesceScheduledAtMs = 0
      if (this.disposed || !this.session || this.getDesktopActivity().suspended) return
      void this.runSyncCycle()
    }, clampedDelayMs)
  }

  private scheduleNextPoll(overrideDelayMs?: number): void {
    this.clearPollTimer()
    if (this.disposed || !this.session || this.getDesktopActivity().suspended) return
    let baseDelayMs =
      overrideDelayMs ??
      (this.status === 'disabled' || this.status === 'unsupported'
        ? jittered(UNSUPPORTED_PROBE_INTERVAL_MS, this.random)
        : this.status === 'ready' && this.stream.isConnected && !this.announcementDirty
          ? jittered(STREAM_CONNECTED_POLL_INTERVAL_MS, this.random)
          : jittered(
              this.getDesktopActivity().foreground
                ? FOREGROUND_INTERVAL_MS
                : BACKGROUND_INTERVAL_MS,
              this.random
            ))
    // When only skill lookups are in independent 403 cooldown (announcements & SSE remain healthy),
    // cap long SSE fallback intervals so skills still retry on their own backoff schedule.
    if (
      overrideDelayMs === undefined &&
      this.status === 'ready' &&
      this.skillsEnabled &&
      (this.skillDirty || this.localCatalogDirty) &&
      this.skillForbiddenUntilMs > this.now()
    ) {
      const skillRetryDelayMs = Math.max(COALESCE_DELAY_MS, this.skillForbiddenUntilMs - this.now())
      baseDelayMs = Math.min(baseDelayMs, skillRetryDelayMs)
    }
    const delayMs = Math.max(
      0,
      Math.round(Math.max(baseDelayMs, this.earliestAutoSyncAtMs() - this.now()))
    )
    this.pollScheduledAtMs = this.now() + delayMs
    this.pollTimer = setTimeout(() => {
      this.pollTimer = undefined
      this.pollScheduledAtMs = 0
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
    // Ignore late pages even if the expired item was on a page we never loaded.
    this.loadedExtraAnnouncementPages = false
    this.announcementMutationSeq += 1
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
      this.unreadAnnouncementCount = Math.max(0, this.unreadAnnouncementCount - expiredUnreadCount)
      this.emitSnapshot()
    }
    this.announcementDirty = true
    this.committedEtag = undefined
    this.scheduleCoalescedSync(0)
  }

  private async runSyncCycle(trigger: 'automatic' | 'manual' = 'automatic'): Promise<void> {
    const active = this.session
    if (this.disposed || !active || this.syncing || this.getDesktopActivity().suspended) return
    if (this.localSkillCheckInFlight) {
      this.rerunPending = true
      return
    }
    // Recheck deadlines in case a failure occurred after the timer was armed.
    const earliestAt = trigger === 'manual' ? this.earliestSyncAtMs() : this.earliestAutoSyncAtMs()
    if (earliestAt > this.now()) {
      this.clearCoalesceTimer()
      this.scheduleSyncAt(earliestAt)
      return
    }

    const opEpoch = this.stateEpoch
    const cyclePromise = this.executeSyncCycle(active, opEpoch)
    this.activeSyncPromise = cyclePromise
    try {
      await cyclePromise
    } finally {
      if (this.activeSyncPromise === cyclePromise) {
        this.activeSyncPromise = undefined
      }
    }
  }

  private async executeSyncCycle(active: SessionIdentity, opEpoch: number): Promise<void> {
    this.clearPollTimer()
    this.clearCoalesceTimer()
    this.syncing = true
    this.rerunPending = false
    this.lastCycleNeedsRerun = false
    const cycleRefreshSeq = this.refreshRequestSeq
    this.lastAttemptedRefreshSeq = Math.max(this.lastAttemptedRefreshSeq, cycleRefreshSeq)
    const controller = new AbortController()
    this.activeController = controller
    const baseSignal = this.operationController?.signal ?? this.sessionController?.signal
    const cycleSignal = baseSignal
      ? AbortSignal.any([baseSignal, controller.signal])
      : controller.signal
    this.emitSnapshot()

    let nextDelayOverride: number | undefined
    try {
      const canUseEtag =
        Boolean(this.committedEtag) &&
        this.status === 'ready' &&
        !this.announcementDirty &&
        !(this.skillsEnabled && (this.skillDirty || this.localCatalogDirty)) &&
        this.announcementBaselineEstablished &&
        (!this.skillsEnabled || this.skillBaselineEstablished)

      const conditional = await this.runRateLimitedNotificationRequest(
        active,
        opEpoch,
        cycleSignal,
        async (api, serverUrl, token) => {
          if (typeof api.syncTeamNotificationsConditional === 'function') {
            return api.syncTeamNotificationsConditional(serverUrl, token, {
              ...(canUseEtag && this.committedEtag ? { ifNoneMatch: this.committedEtag } : {}),
              signal: cycleSignal
            })
          }
          const legacySync = await api.syncTeamNotifications(serverUrl, token, cycleSignal)
          return { notModified: false as const, sync: legacySync }
        }
      )
      if (!this.isActiveEpoch(active, opEpoch)) return

      const candidateEtag = conditional.etag

      if (conditional.notModified) {
        const expMs = parseIsoMs(this.nextExpiryAt)
        const expiryCrossed = expMs !== undefined && this.estimatedServerNowMs() >= expMs
        if (expiryCrossed) {
          const expectedRevision = this.knownAnnouncementRevision
          const result = await this.fetchFirstAnnouncementPage(active, opEpoch, cycleSignal, {
            refreshSeq: cycleRefreshSeq
          })
          if (!this.isActiveEpoch(active, opEpoch)) return
          if (!result.ok) {
            if (result.terminal) return
            this.announcementDirty = true
            this.committedEtag = undefined
            this.syncError = true
            nextDelayOverride =
              result.cooldownWaitMs !== undefined
                ? Math.max(result.cooldownWaitMs, Math.max(0, this.earliestSyncAtMs() - this.now()))
                : this.recordFailureDelay()
          } else if (result.skipped) {
            this.announcementDirty = true
            this.committedEtag = undefined
            this.clearSyncFailure()
            this.rerunPending = true
          } else {
            const revisionMatched =
              !result.revisionMismatch &&
              (expectedRevision === undefined ||
                this.knownAnnouncementRevision === expectedRevision)
            if (!result.revisionMismatch) {
              this.evaluateNotices({
                evaluateAnnouncements: true,
                evaluateSkills: false
              })
            }
            if (revisionMatched) {
              this.clearRestForbiddenOnSuccess()
              this.clearSyncFailure()
              if (candidateEtag) {
                this.committedEtag = candidateEtag
              }
              this.clearExpiredRateLimit()
            } else {
              // Refetch revision diverged from the 304 ETag's revision: invalidate ETag and keep
              // announcements dirty so the next poll reconciles cleanly.
              this.committedEtag = undefined
              this.announcementDirty = true
              this.clearSyncFailure()
            }
          }
        } else {
          this.clearRestForbiddenOnSuccess()
          this.clearSyncFailure()
          if (candidateEtag) {
            this.committedEtag = candidateEtag
          }
          this.clearExpiredRateLimit()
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
        this.skillBaselineEstablished = false
        this.skillForbiddenUntilMs = 0
        this.skillForbiddenStep = 0
        // Clear pending skill refresh flags when skills are disabled so ETag stays usable.
        this.skillDirty = false
        this.localCatalogDirty = false
        this.completedSkillRefreshSeq = Math.max(this.completedSkillRefreshSeq, cycleRefreshSeq)
      } else if (wasReady && !prevSkillsEnabled) {
        this.skillDirty = true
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
        this.announcementDirty ||
        expiryCrossed

      const shouldCheckSkills =
        sync.skills_enabled &&
        (!this.skillBaselineEstablished ||
          this.knownSkillsRevision === undefined ||
          this.knownSkillsRevision !== sync.skills_revision ||
          this.skillDirty ||
          this.localCatalogDirty)

      let announcementsOk = true
      let announcementsSkipped = false
      let announcementsRevisionMismatch = false
      let skillsOk = true
      let skillsSkipped = false
      let skillsForbiddenOnly = false
      let cooldownWaitMs: number | undefined
      let needsErrorBackoff = false

      if (shouldFetchAnnouncements) {
        const result = await this.fetchFirstAnnouncementPage(active, opEpoch, cycleSignal, {
          refreshSeq: cycleRefreshSeq,
          syncRevision: sync.announcement_revision
        })
        if (!this.isActiveEpoch(active, opEpoch)) return
        announcementsOk = result.ok
        announcementsSkipped = Boolean(result.skipped)
        announcementsRevisionMismatch = Boolean(result.revisionMismatch)
        if (result.terminal) return
        if (!announcementsOk) {
          this.announcementDirty = true
          if (result.cooldownWaitMs !== undefined) {
            cooldownWaitMs =
              cooldownWaitMs !== undefined
                ? Math.max(cooldownWaitMs, result.cooldownWaitMs)
                : result.cooldownWaitMs
          } else {
            needsErrorBackoff = true
          }
        }
      }

      if (shouldCheckSkills) {
        const result = await this.checkLocalSkills(
          active,
          opEpoch,
          sync.skills_revision,
          cycleSignal,
          { clearsRemoteDirty: true, refreshSeq: cycleRefreshSeq }
        )
        if (!this.isActiveEpoch(active, opEpoch)) return
        skillsOk = result.ok
        skillsSkipped = Boolean(result.skipped)
        if (result.terminal) return
        if (!skillsOk) {
          this.skillDirty = true
          if (result.skillForbidden) {
            skillsForbiddenOnly = true
          } else if (result.cooldownWaitMs !== undefined) {
            cooldownWaitMs =
              cooldownWaitMs !== undefined
                ? Math.max(cooldownWaitMs, result.cooldownWaitMs)
                : result.cooldownWaitMs
          } else {
            needsErrorBackoff = true
          }
        }
      }

      // Evaluate notices per committed resource so a failure or resource-scoped 403 in one domain
      // never drops live notifications for the resource that succeeded in the same cycle.
      const announcementsCommitted =
        shouldFetchAnnouncements &&
        announcementsOk &&
        !announcementsSkipped &&
        !announcementsRevisionMismatch
      const skillsCommitted = shouldCheckSkills && skillsOk && !skillsSkipped
      if (announcementsCommitted || skillsCommitted) {
        this.evaluateNotices({
          evaluateAnnouncements: announcementsCommitted,
          evaluateSkills: skillsCommitted
        })
      }

      const announcementRevisionMatched =
        !announcementsRevisionMismatch &&
        this.knownAnnouncementRevision === sync.announcement_revision
      const skillsRevisionMatched =
        !this.skillsEnabled || this.knownSkillsRevision === sync.skills_revision
      if (!announcementRevisionMatched) {
        this.announcementDirty = true
      }
      if (!skillsRevisionMatched) {
        this.skillDirty = true
      }

      // Only commit candidateEtag once every required resource in this cycle is fully applied and
      // its applied revision matches the /sync response that produced candidateEtag.
      const fullyApplied =
        announcementsOk &&
        skillsOk &&
        !announcementsSkipped &&
        !skillsSkipped &&
        announcementRevisionMatched &&
        skillsRevisionMatched &&
        !this.announcementDirty &&
        !(this.skillsEnabled && (this.skillDirty || this.localCatalogDirty))

      if (fullyApplied) {
        this.clearRestForbiddenOnSuccess()
        this.committedEtag = candidateEtag
        this.clearSyncFailure()
        this.lastSyncedAt = sync.server_time
        this.clearExpiredRateLimit()
      } else if (announcementsOk && !skillsOk && skillsForbiddenOnly) {
        // Skill-scoped generic 403 must NOT throttle announcement polling or block SSE connect.
        // Keep skillDirty=true and omit candidateEtag while announcements remain healthy.
        this.committedEtag = undefined
        this.clearSyncFailure()
        this.lastSyncedAt = sync.server_time
        this.clearExpiredRateLimit()
        if (announcementsSkipped) {
          this.rerunPending = true
        }
      } else if (!announcementsOk || !skillsOk) {
        this.committedEtag = undefined
        this.syncError = true
        if (needsErrorBackoff) {
          const backoffDelay = this.recordFailureDelay()
          nextDelayOverride = Math.max(
            backoffDelay,
            cooldownWaitMs ?? 0,
            Math.max(0, this.earliestSyncAtMs() - this.now())
          )
        } else if (cooldownWaitMs !== undefined) {
          nextDelayOverride = Math.max(
            cooldownWaitMs,
            Math.max(0, this.earliestSyncAtMs() - this.now())
          )
        } else {
          nextDelayOverride = this.recordFailureDelay()
        }
      } else {
        this.committedEtag = undefined
        this.clearSyncFailure()
        if (announcementsSkipped || skillsSkipped) {
          this.rerunPending = true
        }
      }
    } catch (error) {
      if (!this.isActiveEpoch(active, opEpoch) || isAbortOrCancelled(error)) return
      if (error instanceof CooldownDeferredError) {
        this.syncError = true
        nextDelayOverride = Math.max(
          error.waitMs,
          Math.max(0, this.earliestSyncAtMs() - this.now())
        )
        return
      }
      if (isUnsupportedSyncError(error)) {
        this.enterDisabledState('unsupported')
        return
      }
      if (isNotificationsDisabledError(error)) {
        this.enterDisabledState('disabled')
        return
      }
      if (this.handleAuthError(error)) return

      this.syncError = true
      const retryAfter = error instanceof TeamApiError ? error.retryAfterMs : undefined
      nextDelayOverride = this.recordFailureDelay(retryAfter)
    } finally {
      if (this.activeController === controller) {
        this.activeController = undefined
      }
      if (this.isActiveEpoch(active, opEpoch)) {
        this.syncing = false
        if (this.status === 'ready' && !this.syncError && !this.getDesktopActivity().suspended) {
          this.stream.ensureConnected(active)
        }
        this.emitSnapshot()
        if (
          this.rerunPending &&
          !this.syncError &&
          (this.status === 'ready' || this.status === 'idle')
        ) {
          this.rerunPending = false
          this.lastCycleNeedsRerun = true
          this.scheduleCoalescedSync(COALESCE_DELAY_MS)
        } else {
          this.rerunPending = false
          this.scheduleNextPoll(nextDelayOverride)
        }
      }
    }
  }

  private async fetchFirstAnnouncementPage(
    active: SessionIdentity,
    opEpoch: number,
    signal: AbortSignal,
    options?: { refreshSeq?: number; syncRevision?: string }
  ): Promise<ResourceFetchResult> {
    const preWaitMs = this.earliestSyncAtMs() - this.now()
    if (preWaitMs > 0) {
      return { ok: false, cooldownWaitMs: preWaitMs }
    }
    const startMutationSeq = this.announcementMutationSeq
    const effectiveRefreshSeq = options?.refreshSeq ?? this.refreshRequestSeq
    try {
      const page: TeamAnnouncementListResponse = await this.runRateLimitedNotificationRequest(
        active,
        opEpoch,
        signal,
        (api, serverUrl, token) =>
          api.listTeamAnnouncements(serverUrl, token, { limit: ANNOUNCEMENT_PAGE_LIMIT }, signal)
      )
      if (!this.isActiveEpoch(active, opEpoch)) return { ok: false, terminal: true }
      if (this.announcementMutationSeq !== startMutationSeq) {
        this.rerunPending = true
        this.announcementDirty = true
        return { ok: true, skipped: true }
      }
      if (isOlderNumericRevision(page.announcement_revision, this.knownAnnouncementRevision)) {
        // Only matching reads from /sync and the list can confirm a server rollback.
        // A lone stale page (including 304 and 409 recovery) cannot replace newer data.
        if (page.announcement_revision !== options?.syncRevision) {
          this.announcementDirty = true
          this.committedEtag = undefined
          return { ok: true, revisionMismatch: true }
        }
        this.announcementBaselineEstablished = false
        this.knownImportantAnnouncementIds.clear()
        this.latestNotice = undefined
      }
      this.announcementMutationSeq += 1
      // Cursors are also bound to the earliest expiry, even when the revision is unchanged.
      const canPreserveLoadedPages =
        this.loadedExtraAnnouncementPages &&
        this.nextExpiryAt === page.next_expiry_at &&
        this.knownAnnouncementRevision !== undefined &&
        this.knownAnnouncementRevision === page.announcement_revision
      if (canPreserveLoadedPages) {
        const page1Ids = new Set(page.items.map((item) => item.id))
        const serverMs = parseIsoMs(page.server_time)
        const preservedTail = this.announcements.filter((item) => {
          if (page1Ids.has(item.id)) return false
          const expMs = parseIsoMs(item.expires_at)
          if (serverMs !== undefined && expMs !== undefined && expMs <= serverMs) return false
          return true
        })
        this.announcements = [...page.items, ...preservedTail]
        this.nextCursor = page.next_cursor === null ? null : this.nextCursor
        if (page.next_cursor === null && preservedTail.length === 0) {
          this.loadedExtraAnnouncementPages = false
        }
      } else {
        this.announcements = [...page.items]
        this.nextCursor = page.next_cursor
        this.loadedExtraAnnouncementPages = false
      }
      this.unreadAnnouncementCount = page.unread_count
      this.nextExpiryAt = page.next_expiry_at
      this.knownAnnouncementRevision = page.announcement_revision
      this.completedAnnouncementRefreshSeq = Math.max(
        this.completedAnnouncementRefreshSeq,
        effectiveRefreshSeq
      )
      if (this.refreshRequestSeq === effectiveRefreshSeq) {
        this.announcementDirty = false
      } else {
        this.rerunPending = true
      }
      this.scheduleExpiryTimer(page.server_time, page.next_expiry_at)
      return { ok: true }
    } catch (error) {
      if (!this.isActiveEpoch(active, opEpoch) || isAbortOrCancelled(error)) {
        return { ok: false, terminal: true }
      }
      if (error instanceof CooldownDeferredError) {
        return { ok: false, cooldownWaitMs: error.waitMs }
      }
      if (isNotificationsDisabledError(error)) {
        this.enterDisabledState('disabled')
        return { ok: false, terminal: true }
      }
      if (this.handleAuthError(error)) {
        return { ok: false, terminal: true }
      }
      if (
        error instanceof TeamApiError &&
        error.retryAfterMs !== undefined &&
        error.retryAfterMs > 0
      ) {
        const delayMs = this.recordRateLimit(error.retryAfterMs)
        return { ok: false, cooldownWaitMs: delayMs }
      }
      return { ok: false }
    }
  }

  private async refreshAnnouncementsOnly(active: SessionIdentity, opEpoch: number): Promise<void> {
    const signal = this.operationController?.signal
    if (!signal || signal.aborted) return
    const waitMs = this.earliestSyncAtMs() - this.now()
    if (waitMs > 0) {
      this.announcementDirty = true
      this.committedEtag = undefined
      this.scheduleCoalescedSync(waitMs)
      return
    }
    const res = await this.fetchFirstAnnouncementPage(active, opEpoch, signal)
    if (!this.isActiveEpoch(active, opEpoch)) return
    if (!res.ok) {
      if (res.terminal) return
      this.announcementDirty = true
      this.committedEtag = undefined
      this.syncError = true
      const nextDelay =
        res.cooldownWaitMs !== undefined
          ? Math.max(res.cooldownWaitMs, Math.max(0, this.earliestSyncAtMs() - this.now()))
          : this.recordFailureDelay()
      this.emitSnapshot()
      this.scheduleNextPoll(nextDelay)
      return
    }
    if (res.skipped) {
      this.announcementDirty = true
      this.committedEtag = undefined
      this.scheduleCoalescedSync(COALESCE_DELAY_MS)
      return
    }
    // Recovering a page after a 409 does not establish that /sync has recovered.
    if (res.revisionMismatch) {
      // Refused to regress to an older revision on 409 recovery: keep announcements dirty,
      // invalidate ETag, and reconcile on the normal (non-10m) poll interval.
      this.announcementDirty = true
      this.committedEtag = undefined
      this.syncError = false
      this.emitSnapshot()
      this.scheduleNextPoll()
      return
    }
    this.syncError = false
    this.evaluateNotices({
      evaluateAnnouncements: true,
      evaluateSkills: false
    })
    this.emitSnapshot()
  }

  private async recheckLocalSkillsOnly(): Promise<void> {
    const active = this.session
    const opEpoch = this.stateEpoch
    const signal = this.operationController?.signal
    if (
      this.disposed ||
      !active ||
      !signal ||
      signal.aborted ||
      this.status !== 'ready' ||
      this.getDesktopActivity().suspended ||
      !this.skillsEnabled
    ) {
      return
    }
    const globalWaitMs = this.earliestAutoSyncAtMs() - this.now()
    if (globalWaitMs > 0) {
      this.localCatalogDirty = true
      this.scheduleCoalescedSync(globalWaitMs)
      return
    }
    if (this.skillForbiddenUntilMs > this.now()) {
      // Skill lookup is in independent 403 cooldown: keep localCatalogDirty and ensure a poll
      // fires no later than skillForbiddenUntilMs without postponing an earlier announcement poll
      // or cancelling any earlier coalesced announcement sync (such as an SSE wakeup).
      this.localCatalogDirty = true
      this.committedEtag = undefined
      const skillTargetAtMs = Math.max(this.now() + COALESCE_DELAY_MS, this.skillForbiddenUntilMs)
      if (this.pollTimer === undefined || this.pollScheduledAtMs > skillTargetAtMs) {
        this.scheduleNextPoll()
      }
      return
    }
    if (this.localSkillCheckInFlight || this.syncing) {
      if (this.syncing) {
        this.localCatalogDirty = true
        this.rerunPending = true
      } else {
        this.localSkillRecheckPending = true
      }
      return
    }
    this.localSkillCheckInFlight = true
    const checkPromise = (async () => {
      const res = await this.checkLocalSkills(active, opEpoch, this.knownSkillsRevision, signal, {
        clearsRemoteDirty: false
      })
      if (!this.isActiveEpoch(active, opEpoch)) return
      if (res.skipped) {
        this.localSkillRecheckPending = true
        return
      }
      if (!res.ok) {
        if (res.terminal) return
        this.localCatalogDirty = true
        this.committedEtag = undefined
        if (res.skillForbidden) {
          this.emitSnapshot()
          const skillTargetAtMs = Math.max(
            this.now() + COALESCE_DELAY_MS,
            this.skillForbiddenUntilMs
          )
          if (this.pollTimer === undefined || this.pollScheduledAtMs > skillTargetAtMs) {
            this.scheduleNextPoll()
          }
          return
        }
        this.syncError = true
        const nextDelay =
          res.cooldownWaitMs !== undefined
            ? Math.max(res.cooldownWaitMs, Math.max(0, this.earliestSyncAtMs() - this.now()))
            : this.recordFailureDelay()
        this.emitSnapshot()
        this.scheduleNextPoll(nextDelay)
        return
      }
      this.evaluateNotices({
        evaluateAnnouncements: false,
        evaluateSkills: true
      })
      this.emitSnapshot()
    })()
    this.activeLocalSkillCheck = checkPromise
    this.activeSyncPromise = checkPromise
    try {
      await checkPromise
    } finally {
      if (this.activeSyncPromise === checkPromise) {
        this.activeSyncPromise = undefined
      }
      if (this.activeLocalSkillCheck === checkPromise) {
        this.activeLocalSkillCheck = undefined
        this.localSkillCheckInFlight = false
      }
      if (this.isActiveEpoch(active, opEpoch)) {
        if (this.rerunPending) {
          this.rerunPending = false
          if (this.localSkillRecheckPending) {
            this.localSkillRecheckPending = false
            this.localCatalogDirty = true
          }
          this.scheduleCoalescedSync(0)
        } else if (this.localSkillRecheckPending) {
          this.localSkillRecheckPending = false
          void this.recheckLocalSkillsOnly()
        }
      }
    }
  }

  private async checkLocalSkills(
    active: SessionIdentity,
    opEpoch: number,
    targetRevision: string | undefined,
    signal: AbortSignal,
    options: { clearsRemoteDirty: boolean; refreshSeq?: number }
  ): Promise<ResourceFetchResult> {
    const globalWaitMs = this.earliestSyncAtMs() - this.now()
    if (globalWaitMs > 0) {
      return { ok: false, cooldownWaitMs: globalWaitMs }
    }
    const skillForbiddenWaitMs = this.skillForbiddenUntilMs - this.now()
    if (skillForbiddenWaitMs > 0) {
      return { ok: false, skillForbidden: true, cooldownWaitMs: skillForbiddenWaitMs }
    }
    const startCatalogSeq = this.localCatalogSeq
    const effectiveRefreshSeq = options.refreshSeq ?? this.refreshRequestSeq
    try {
      if (this.getDesktopActivity().suspended) {
        this.localCatalogDirty = true
        return { ok: true, skipped: true }
      }
      const matched = await readMatchedLocalTeamSkills(this.skills, active.serverUrl, active.orgId)
      if (!this.isActiveEpoch(active, opEpoch) || signal.aborted) {
        return { ok: false, terminal: true }
      }
      if (this.getDesktopActivity().suspended || this.localCatalogSeq !== startCatalogSeq) {
        this.localCatalogDirty = true
        this.rerunPending = true
        return { ok: true, skipped: true }
      }

      // Re-check global rate-limit and skill-forbidden deadlines before every remote lookup batch
      // and post-401 auth-refresh retry (both after local disk reads and between 100-item chunks).
      const nextChanges = await resolveTeamSkillChanges(this.team, matched, signal, (batch) =>
        this.runRateLimitedNotificationRequest(active, opEpoch, signal, (api, serverUrl, token) => {
          if (this.getDesktopActivity().suspended) {
            this.localCatalogDirty = true
            throw new TeamApiError('cancelled', 'Skill lookup suspended.')
          }
          const batchSkillWaitMs = this.skillForbiddenUntilMs - this.now()
          if (batchSkillWaitMs > 0) {
            throw new CooldownDeferredError(batchSkillWaitMs)
          }
          if (typeof api.teamSkill === 'function') {
            return api.teamSkill(serverUrl, token, { kind: 'lookup', ids: batch }, signal)
          }
          return this.team.teamSkill({ kind: 'lookup', ids: batch }, signal)
        })
      )

      if (!this.isActiveEpoch(active, opEpoch) || signal.aborted) {
        return { ok: false, terminal: true }
      }
      if (this.localCatalogSeq !== startCatalogSeq) {
        // Local skill catalog changed mid-flight: discard stale result and recheck.
        this.localCatalogDirty = true
        this.rerunPending = true
        return { ok: true, skipped: true }
      }

      this.skillChanges = nextChanges
      this.pruneSeenSkillKeys(nextChanges)
      if (targetRevision !== undefined) {
        this.knownSkillsRevision = targetRevision
      }
      this.skillForbiddenStep = 0
      this.skillForbiddenUntilMs = 0
      this.localCatalogDirty = false
      if (options.clearsRemoteDirty) {
        this.completedSkillRefreshSeq = Math.max(this.completedSkillRefreshSeq, effectiveRefreshSeq)
        if (this.refreshRequestSeq === effectiveRefreshSeq) {
          this.skillDirty = false
        } else {
          this.rerunPending = true
        }
      }
      return { ok: true }
    } catch (error) {
      if (!this.isActiveEpoch(active, opEpoch) || isAbortOrCancelled(error)) {
        return { ok: false, terminal: true }
      }
      if (error instanceof CooldownDeferredError) {
        const activeGlobalWaitMs = this.earliestSyncAtMs() - this.now()
        if (activeGlobalWaitMs <= 0 && this.skillForbiddenUntilMs > this.now()) {
          return {
            ok: false,
            skillForbidden: true,
            cooldownWaitMs: Math.max(error.waitMs, this.skillForbiddenUntilMs - this.now())
          }
        }
        return { ok: false, cooldownWaitMs: error.waitMs }
      }
      if (isAccountBlockingAuthError(error)) {
        this.handleAuthError(error)
        return { ok: false, terminal: true }
      }
      if (isResourceForbiddenError(error)) {
        // Isolate skill-endpoint 403 from announcements so same-cycle announcements and their live
        // notifications remain intact while skill checks back off independently.
        const index = Math.min(this.skillForbiddenStep, BACKOFF_SCHEDULE_MS.length - 1)
        this.skillForbiddenStep = Math.min(
          this.skillForbiddenStep + 1,
          BACKOFF_SCHEDULE_MS.length - 1
        )
        const delayMs = jittered(BACKOFF_SCHEDULE_MS[index], this.random)
        this.skillForbiddenUntilMs = Math.max(this.skillForbiddenUntilMs, this.now() + delayMs)
        this.triggerBoundedForbiddenAuthCheck()
        return { ok: false, skillForbidden: true, cooldownWaitMs: delayMs }
      }
      if (
        error instanceof TeamApiError &&
        error.retryAfterMs !== undefined &&
        error.retryAfterMs > 0
      ) {
        const delayMs = this.recordRateLimit(error.retryAfterMs)
        return { ok: false, cooldownWaitMs: delayMs }
      }
      // On partial batch failure, storage unavailable, or network error:
      // never fabricate removed items and never advance knownSkillsRevision.
      return { ok: false }
    }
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
    if (scope.evaluateAnnouncements) {
      // Only unread important announcements emit live popup toast events (latestNotice);
      // normal announcements, new skill/case notices, and skill changes remain badge/list only.
      const currentImportant = this.announcements.filter((item) => {
        if (item.read_at) return false
        const kind = item.kind ?? 'announcement'
        return kind === 'announcement' && item.priority === 'important'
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
        for (const item of currentImportant) {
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
          newImportant.push(item)
        }
      }
    }

    if (scope.evaluateSkills && this.skillsEnabled && !this.skillBaselineEstablished) {
      this.skillBaselineEstablished = true
    }

    if (newImportant.length === 0) {
      return
    }
    if (!this.session) return

    this.noticeSequence += 1
    this.latestNotice = {
      id: `${this.session.scopeKey}:${this.noticeSequence}`,
      connectionKey: this.session.scopeKey,
      importantAnnouncementCount: newImportant.length,
      newSkillCount: 0,
      newCaseCount: 0,
      skillUpdateCount: 0,
      skillRemovedCount: 0,
      firstAnnouncementTitle: newImportant[0]?.title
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
    this.stateEpoch += 1
    this.stream.stop()
    this.activeController?.abort()
    this.activeController = undefined
    this.operationController?.abort()
    this.operationController = this.session ? new AbortController() : undefined
    this.clearPollTimer()
    this.clearCoalesceTimer()
    this.clearExpiryTimer()

    this.status = nextStatus
    this.syncing = false
    this.clearSyncFailure()
    this.skillForbiddenUntilMs = 0
    this.skillForbiddenStep = 0
    this.rerunPending = false
    this.announcementDirty = false
    this.skillDirty = false
    this.localCatalogDirty = false
    this.localSkillCheckInFlight = false
    this.localSkillRecheckPending = false
    this.activeLocalSkillCheck = undefined
    this.activeSyncPromise = undefined
    this.skillsEnabled = false
    this.knownAnnouncementRevision = undefined
    this.knownSkillsRevision = undefined
    this.committedEtag = undefined
    this.announcements = []
    this.unreadAnnouncementCount = 0
    this.nextExpiryAt = null
    this.nextCursor = null
    this.loadedExtraAnnouncementPages = false
    this.loadingMoreAnnouncements = false
    this.skillChanges = []
    this.seenSkillChangeKeys.clear()
    this.knownImportantAnnouncementIds.clear()
    this.announcementBaselineEstablished = false
    this.announcementBaselineFloorMs = undefined
    this.skillBaselineEstablished = false
    this.latestNotice = undefined
    this.emitSnapshot()
    this.scheduleNextPoll()
  }

  private enterForbiddenIdleBackoff(delayMs: number): void {
    this.stateEpoch += 1
    this.stream.stop()
    this.activeController?.abort()
    this.activeController = undefined
    this.operationController?.abort()
    this.operationController = this.session ? new AbortController() : undefined
    this.clearPollTimer()
    this.clearCoalesceTimer()
    this.clearExpiryTimer()

    // Keep the session attached so backoff retries continue automatically even if account check
    // still returns authenticated, while clearing visible notification state to idle.
    this.status = 'idle'
    this.syncing = false
    this.syncError = true
    this.skillForbiddenUntilMs = 0
    this.skillForbiddenStep = 0
    this.rerunPending = false
    this.announcementDirty = false
    this.skillDirty = false
    this.localCatalogDirty = false
    this.localSkillCheckInFlight = false
    this.localSkillRecheckPending = false
    this.activeLocalSkillCheck = undefined
    this.activeSyncPromise = undefined
    this.skillsEnabled = false
    this.knownAnnouncementRevision = undefined
    this.knownSkillsRevision = undefined
    this.committedEtag = undefined
    this.announcements = []
    this.unreadAnnouncementCount = 0
    this.nextExpiryAt = null
    this.nextCursor = null
    this.loadedExtraAnnouncementPages = false
    this.loadingMoreAnnouncements = false
    this.skillChanges = []
    this.seenSkillChangeKeys.clear()
    this.knownImportantAnnouncementIds.clear()
    this.announcementBaselineEstablished = false
    this.announcementBaselineFloorMs = undefined
    this.skillBaselineEstablished = false
    this.latestNotice = undefined
    this.emitSnapshot()
    this.scheduleNextPoll(delayMs)
  }

  private enterRestForbiddenState(): void {
    const index = Math.min(this.restForbiddenStep, BACKOFF_SCHEDULE_MS.length - 1)
    this.restForbiddenStep = Math.min(this.restForbiddenStep + 1, BACKOFF_SCHEDULE_MS.length - 1)
    const delayMs = jittered(BACKOFF_SCHEDULE_MS[index], this.random)
    this.restForbiddenUntilMs = Math.max(this.restForbiddenUntilMs, this.now() + delayMs)

    this.enterForbiddenIdleBackoff(delayMs)
    this.triggerBoundedForbiddenAuthCheck()
  }

  private handleAuthError(error: unknown, source: 'rest' | 'stream' = 'rest'): boolean {
    if (!(error instanceof TeamApiError)) return false
    if (isAccountBlockingAuthError(error)) {
      const failedScopeKey = this.session?.scopeKey
      if (!failedScopeKey) {
        this.resetForSession(undefined)
        this.onAuthBlocked?.()
        return true
      }
      const existing =
        this.authBlockedCooldown?.scopeKey === failedScopeKey ? this.authBlockedCooldown : undefined
      const stepIndex = Math.min(existing?.step ?? 0, BACKOFF_SCHEDULE_MS.length - 1)
      const delayMs = jittered(BACKOFF_SCHEDULE_MS[stepIndex], this.random)
      const nextRetryAtMs = Math.max(existing?.retryAtMs ?? 0, this.now() + delayMs)
      const shouldTriggerRecheck = !existing?.recheckTriggered
      this.authBlockedCooldown = {
        scopeKey: failedScopeKey,
        retryAtMs: nextRetryAtMs,
        step: Math.min(stepIndex + 1, BACKOFF_SCHEDULE_MS.length - 1),
        recheckTriggered: true,
        source: existing?.source === 'stream' || source === 'stream' ? 'stream' : 'rest'
      }
      if (shouldTriggerRecheck) {
        this.resetForSession(undefined)
        this.onAuthBlocked?.()
      } else if (this.resolveSession(this.team.getView())?.scopeKey === failedScopeKey) {
        this.enterForbiddenIdleBackoff(delayMs)
      } else {
        this.resetForSession(undefined)
      }
      return true
    }
    if (isResourceForbiddenError(error)) {
      this.enterRestForbiddenState()
      return true
    }
    return false
  }

  private recordRateLimit(retryAfterMs: number): number {
    const delayMs = Math.round(retryAfterMs + this.random() * 2_000)
    const scopeKey = this.session?.scopeKey
    if (scopeKey) {
      const existingUntil =
        this.rateLimitCooldown?.scopeKey === scopeKey ? this.rateLimitCooldown.retryAtMs : 0
      this.rateLimitCooldown = {
        scopeKey,
        retryAtMs: Math.max(existingUntil, this.now() + delayMs)
      }
    }
    return delayMs
  }

  private clearSyncFailure(): void {
    this.syncError = false
    this.failureBackoff = undefined
  }

  private recordFailureDelay(retryAfterMs?: number): number {
    if (retryAfterMs !== undefined && Number.isFinite(retryAfterMs) && retryAfterMs > 0) {
      return this.recordRateLimit(retryAfterMs)
    }
    const step = this.failureBackoff?.step ?? 0
    const delayMs = jittered(BACKOFF_SCHEDULE_MS[step], this.random)
    if (this.session) {
      this.failureBackoff = {
        scopeKey: this.session.scopeKey,
        retryAtMs: this.now() + delayMs,
        step: Math.min(step + 1, BACKOFF_SCHEDULE_MS.length - 1)
      }
    }
    return delayMs
  }

  private clearPollTimer(): void {
    if (this.pollTimer !== undefined) {
      clearTimeout(this.pollTimer)
      this.pollTimer = undefined
    }
    this.pollScheduledAtMs = 0
  }

  private clearCoalesceTimer(): void {
    if (this.coalesceTimer !== undefined) {
      clearTimeout(this.coalesceTimer)
      this.coalesceTimer = undefined
    }
    this.coalesceScheduledAtMs = 0
  }

  private clearExpiryTimer(): void {
    if (this.expiryTimer !== undefined) {
      clearTimeout(this.expiryTimer)
      this.expiryTimer = undefined
    }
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
          connectionKey: this.session.scopeKey,
          serverClockOffsetMs: this.serverClockOffsetMs,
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
