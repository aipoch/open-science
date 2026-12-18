import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { TeamApiError, type TeamView } from '../../shared/team'
import {
  teamAnnouncementListResponseSchema,
  type TeamAnnouncementDetail,
  type TeamAnnouncementListResponse,
  type TeamAnnouncementMarkReadResponse,
  type TeamNotificationSnapshot,
  type TeamSyncResponse
} from '../../shared/team-notifications'
import type { DesktopActivityState } from '../resource-diagnostics/activity'
import type { SkillCatalogModule } from '../skills/catalog'
import { TeamNotificationSyncService } from './team-notifications'

type OrgLocalSkillEntry = Awaited<ReturnType<SkillCatalogModule['organizationLocalSkills']>>[number]

const makeAuthenticatedView = (overrides: Partial<TeamView> = {}): TeamView => ({
  state: 'authenticated',
  serverUrl: 'https://team.example.com',
  orgId: 'org_1',
  accountId: 'usr_1',
  accountName: 'Member A',
  ...overrides
})

const createSkillDir = (
  root: string,
  name: string,
  receipt?: Record<string, unknown>,
  options: { dirSuffix?: string; displayName?: string } = {}
): OrgLocalSkillEntry => {
  const dir = join(root, options.dirSuffix ? `${name}-${options.dirSuffix}` : name)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: test\n---\n`)
  if (receipt) {
    writeFileSync(join(dir, '.source.json'), JSON.stringify({ lab: receipt }))
  }
  return {
    skill: {
      id: `local_${options.dirSuffix ? `${name}_${options.dirSuffix}` : name}`,
      name,
      displayName: options.displayName ?? name,
      description: 'test',
      origin: 'user',
      sourceDir: dir,
      entryFile: join(dir, 'SKILL.md')
    },
    available: true,
    enabled: true
  } as unknown as OrgLocalSkillEntry
}

const makeReceipt = (
  skillId: string,
  skillName: string,
  version = '1.0.0',
  orgId = 'org_1'
): Record<string, unknown> => ({
  serverUrl: 'https://team.example.com',
  orgId,
  skillId,
  code: 'ABCDEFGH',
  id: skillName,
  version,
  artifactSha256: 'a'.repeat(64),
  contentSha256: 'b'.repeat(64),
  descriptorSha256: 'c'.repeat(64),
  installedContentSha256: 'b'.repeat(64)
})

type TestHarness = {
  tempRoot: string
  service: TeamNotificationSyncService
  api: {
    syncTeamNotifications: ReturnType<typeof vi.fn<() => Promise<TeamSyncResponse>>>
    listTeamAnnouncements: ReturnType<
      typeof vi.fn<
        (
          serverUrl: string,
          token: string,
          options?: { limit?: number; cursor?: string }
        ) => Promise<TeamAnnouncementListResponse>
      >
    >
    getTeamAnnouncement: ReturnType<
      typeof vi.fn<
        (serverUrl: string, token: string, id: string) => Promise<TeamAnnouncementDetail>
      >
    >
    markTeamAnnouncementRead: ReturnType<
      typeof vi.fn<
        (serverUrl: string, token: string, id: string) => Promise<TeamAnnouncementMarkReadResponse>
      >
    >
  }
  teamSkill: ReturnType<typeof vi.fn>
  onAuthBlocked: ReturnType<typeof vi.fn<() => void>>
  onRecoverUnreachable: ReturnType<typeof vi.fn<() => void>>
  snapshots: TeamNotificationSnapshot[]
  setView: (next: TeamView, nextGeneration?: number) => void
  setActivity: (next: DesktopActivityState) => void
  setLocalSkills: (next: OrgLocalSkillEntry[]) => void
  advanceClockMs: (deltaMs: number) => void
}

const makeHarness = (
  tempRoot: string,
  initialNowMs = Date.parse('2026-12-16T08:00:00Z')
): TestHarness => {
  let view: TeamView = { state: 'signedOut' }
  let generation = 1
  let nowMs = initialNowMs
  let activity: DesktopActivityState = { foreground: true, suspended: false }
  const activityListeners = new Set<
    (next: DesktopActivityState, prev: DesktopActivityState) => void
  >()
  let localSkills: OrgLocalSkillEntry[] = []
  const snapshots: TeamNotificationSnapshot[] = []
  const onAuthBlocked = vi.fn<() => void>()
  const onRecoverUnreachable = vi.fn<() => void>()

  const api = {
    syncTeamNotifications: vi.fn<() => Promise<TeamSyncResponse>>(),
    listTeamAnnouncements:
      vi.fn<
        (
          serverUrl: string,
          token: string,
          options?: { limit?: number; cursor?: string }
        ) => Promise<TeamAnnouncementListResponse>
      >(),
    getTeamAnnouncement:
      vi.fn<(serverUrl: string, token: string, id: string) => Promise<TeamAnnouncementDetail>>(),
    markTeamAnnouncementRead:
      vi.fn<
        (serverUrl: string, token: string, id: string) => Promise<TeamAnnouncementMarkReadResponse>
      >()
  }
  const teamSkill = vi.fn()

  const service = new TeamNotificationSyncService({
    team: {
      getView: () => view,
      getConnectionGeneration: () => generation,
      teamNotifications: (execute) =>
        execute(
          api as unknown as Parameters<typeof execute>[0],
          view.serverUrl ?? 'https://team.example.com',
          'tok_1'
        ),
      teamSkill
    },
    skills: {
      organizationLocalSkills: async () => localSkills
    },
    getDesktopActivity: () => activity,
    subscribeDesktopActivity: (listener) => {
      activityListeners.add(listener)
      return () => activityListeners.delete(listener)
    },
    onChanged: (snapshot) => {
      snapshots.push(snapshot)
    },
    onAuthBlocked,
    onRecoverUnreachable,
    now: () => nowMs,
    random: () => 0.5
  })

  return {
    tempRoot,
    service,
    api,
    teamSkill,
    onAuthBlocked,
    onRecoverUnreachable,
    snapshots,
    setView: (next: TeamView, nextGeneration?: number) => {
      view = next
      if (nextGeneration !== undefined) generation = nextGeneration
      service.handleTeamViewChanged()
    },
    setActivity: (next: DesktopActivityState) => {
      const prev = activity
      activity = next
      for (const listener of activityListeners) listener(next, prev)
    },
    setLocalSkills: (next: OrgLocalSkillEntry[]) => {
      localSkills = next
    },
    advanceClockMs: (deltaMs: number) => {
      nowMs += deltaMs
    }
  }
}

describe('TeamNotificationSyncService', () => {
  let tempRoot: string

  beforeEach(() => {
    vi.useFakeTimers()
    tempRoot = mkdtempSync(join(tmpdir(), 'team-notif-test-'))
  })

  afterEach(() => {
    vi.useRealTimers()
    rmSync(tempRoot, { recursive: true, force: true })
  })

  it('initializes silently on login even with revision 0 and skips skill lookup when no receipts match', async () => {
    const h = makeHarness(tempRoot)
    h.api.syncTeamNotifications.mockResolvedValue({
      enabled: true,
      server_time: '2026-12-16T08:00:00Z',
      announcement_revision: '0',
      skills_revision: '0',
      skills_enabled: true
    })
    h.api.listTeamAnnouncements.mockResolvedValue({
      announcement_revision: '0',
      server_time: '2026-12-16T08:00:00Z',
      unread_count: 1,
      next_expiry_at: null,
      next_cursor: null,
      items: [
        {
          id: 'ann_1',
          title: 'Initial Notice',
          priority: 'important',
          publisher: 'Team Admin',
          published_at: '2026-12-16T07:59:00Z',
          expires_at: null,
          read_at: null
        }
      ]
    })

    h.setView(makeAuthenticatedView())
    await vi.advanceTimersByTimeAsync(10)

    const snap = h.service.getSnapshot()
    expect(snap.status).toBe('ready')
    expect(snap.announcements).toHaveLength(1)
    expect(snap.unreadAnnouncementCount).toBe(1)
    expect(snap.hasBadgeDot).toBe(true)
    // First sync restores silently without firing a live toast notice.
    expect(snap.notice).toBeUndefined()
    // Zero matching local team receipts must never call POST /api/skills/lookup.
    expect(h.teamSkill).not.toHaveBeenCalled()

    h.service.dispose()
  })

  it('does not fabricate removed skills or advance skills revision on partial 101-item batch failure', async () => {
    const h = makeHarness(tempRoot)
    const entries: OrgLocalSkillEntry[] = []
    for (let i = 1; i <= 101; i += 1) {
      entries.push(
        createSkillDir(tempRoot, `skill-${i}`, makeReceipt(`skl_${i}`, `skill-${i}`, '1.0.0'))
      )
    }
    h.setLocalSkills(entries)

    h.api.syncTeamNotifications.mockResolvedValue({
      enabled: true,
      server_time: '2026-12-16T08:00:00Z',
      announcement_revision: '0',
      skills_revision: '5',
      skills_enabled: true
    })
    h.api.listTeamAnnouncements.mockResolvedValue({
      announcement_revision: '0',
      server_time: '2026-12-16T08:00:00Z',
      unread_count: 0,
      next_expiry_at: null,
      next_cursor: null,
      items: []
    })
    // First batch of 100 succeeds, second batch of 1 fails.
    h.teamSkill
      .mockResolvedValueOnce({
        items: Array.from({ length: 100 }, (_, i) => ({
          id: `skl_${i + 1}`,
          skill_name: `skill-${i + 1}`,
          display_name: `Skill ${i + 1}`,
          version: '1.0.0',
          changelog: '',
          updated_at: '2026-12-16T07:00:00Z',
          owner_id: 'usr_owner',
          can_update: false,
          content_sha256: 'b'.repeat(64),
          descriptor_sha256: 'c'.repeat(64),
          sha256: 'a'.repeat(64),
          code: 'ABCDEFGH',
          size_bytes: 100
        }))
      })
      .mockRejectedValueOnce(new TeamApiError('server-error', 'batch 2 failed', 503))

    h.setView(makeAuthenticatedView())
    await h.service.refresh()

    expect(h.teamSkill).toHaveBeenCalledTimes(2)
    expect(h.service.getSnapshot().skillChanges).toEqual([])
    expect(h.service.getSnapshot().syncError).toBe(true)

    // Next retry after 30s backoff succeeds and finds skl_1 updated and skl_101 removed.
    h.teamSkill
      .mockResolvedValueOnce({
        items: Array.from({ length: 100 }, (_, i) => ({
          id: `skl_${i + 1}`,
          skill_name: `skill-${i + 1}`,
          display_name: `Skill ${i + 1}`,
          version: i === 0 ? '1.2.0' : '1.0.0',
          changelog: i === 0 ? 'Release notes for version 1.2.0' : '',
          updated_at: '2026-12-16T08:00:00Z',
          owner_id: 'usr_owner',
          can_update: false,
          content_sha256: 'b'.repeat(64),
          descriptor_sha256: 'c'.repeat(64),
          sha256: 'a'.repeat(64),
          code: 'ABCDEFGH',
          size_bytes: 100
        }))
      })
      .mockResolvedValueOnce({ items: [] })

    await h.service.refresh()
    const afterRetry = h.service.getSnapshot()
    expect(afterRetry.syncError).toBe(false)
    expect(afterRetry.skillChanges).toHaveLength(2)
    expect(afterRetry.skillChanges.find((c) => c.skillId === 'skl_1')?.kind).toBe('update')
    expect(afterRetry.skillChanges.find((c) => c.skillId === 'skl_101')?.kind).toBe('removed')

    // Acknowledging clears unseen dot while keeping update/removed items in the list.
    h.service.acknowledgeSkillChanges(afterRetry.unseenSkillChangeKeys)
    expect(h.service.getSnapshot().hasBadgeDot).toBe(false)
    expect(h.service.getSnapshot().skillChanges).toHaveLength(2)

    h.service.dispose()
  })

  it('respects 429 Retry-After, clears state on logout/re-login, and enters unsupported on 404', async () => {
    const h = makeHarness(tempRoot)
    h.api.syncTeamNotifications
      .mockResolvedValueOnce({
        enabled: true,
        server_time: '2026-12-16T08:00:00Z',
        announcement_revision: '1',
        skills_revision: '0',
        skills_enabled: true
      })
      .mockRejectedValueOnce(
        new TeamApiError('rate-limited', 'slow down', 429, 'RATE_LIMITED', undefined, 45_000)
      )
      .mockResolvedValueOnce({
        enabled: true,
        server_time: '2026-12-16T08:01:00Z',
        announcement_revision: '2',
        skills_revision: '0',
        skills_enabled: true
      })
    h.api.listTeamAnnouncements
      .mockResolvedValueOnce({
        announcement_revision: '1',
        server_time: '2026-12-16T08:00:00Z',
        unread_count: 0,
        next_expiry_at: null,
        next_cursor: null,
        items: []
      })
      .mockResolvedValueOnce({
        announcement_revision: '2',
        server_time: '2026-12-16T08:01:00Z',
        unread_count: 1,
        next_expiry_at: null,
        next_cursor: null,
        items: [
          {
            id: 'ann_new',
            title: 'Important Notice',
            priority: 'important',
            publisher: 'Team Admin',
            published_at: '2026-12-16T08:00:55Z',
            expires_at: null,
            read_at: null
          }
        ]
      })

    h.setView(makeAuthenticatedView())
    await vi.advanceTimersByTimeAsync(10)
    expect(h.api.syncTeamNotifications).toHaveBeenCalledTimes(1)

    // Foreground poll at 10s hits 429 with 45s Retry-After (+1s with random=0.5).
    await vi.advanceTimersByTimeAsync(10_000)
    expect(h.api.syncTeamNotifications).toHaveBeenCalledTimes(2)
    expect(h.service.getSnapshot().syncError).toBe(true)

    // Must not poll again before Retry-After elapses.
    await vi.advanceTimersByTimeAsync(40_000)
    expect(h.api.syncTeamNotifications).toHaveBeenCalledTimes(2)

    await vi.advanceTimersByTimeAsync(10_000)
    expect(h.api.syncTeamNotifications).toHaveBeenCalledTimes(3)
    const recovered = h.service.getSnapshot()
    expect(recovered.syncError).toBe(false)
    expect(recovered.notice?.importantAnnouncementCount).toBe(1)
    expect(recovered.notice?.firstAnnouncementTitle).toBe('Important Notice')

    // Logout clears all in-memory state immediately.
    h.setView({ state: 'signedOut' }, 2)
    expect(h.service.getSnapshot().status).toBe('idle')
    expect(h.service.getSnapshot().announcements).toEqual([])

    // Old server returning 404 on /api/me/sync disables Team notifications silently.
    h.api.syncTeamNotifications.mockRejectedValueOnce(
      new TeamApiError('server-error', 'not found', 404, 'NOT_FOUND')
    )
    h.setView(makeAuthenticatedView(), 3)
    await vi.advanceTimersByTimeAsync(10)
    expect(h.service.getSnapshot().status).toBe('unsupported')
    expect(h.service.getSnapshot().hasBadgeDot).toBe(false)

    h.service.dispose()
  })

  it('reloads first page on 409 ANNOUNCEMENT_LIST_CHANGED and marks read safely', async () => {
    const h = makeHarness(tempRoot)
    h.api.syncTeamNotifications.mockResolvedValue({
      enabled: true,
      server_time: '2026-12-16T08:00:00Z',
      announcement_revision: '1',
      skills_revision: '0',
      skills_enabled: false
    })
    h.api.listTeamAnnouncements
      .mockResolvedValueOnce({
        announcement_revision: '1',
        server_time: '2026-12-16T08:00:00Z',
        unread_count: 2,
        next_expiry_at: null,
        next_cursor: 'cursor_p2',
        items: [
          {
            id: 'ann_1',
            title: 'Notice 1',
            priority: 'normal',
            publisher: 'Team Admin',
            published_at: '2026-12-16T08:00:00Z',
            expires_at: null,
            read_at: null
          }
        ]
      })
      .mockRejectedValueOnce(
        new TeamApiError('server-error', 'changed', 409, 'ANNOUNCEMENT_LIST_CHANGED')
      )
      .mockResolvedValueOnce({
        announcement_revision: '2',
        server_time: '2026-12-16T08:00:05Z',
        unread_count: 1,
        next_expiry_at: null,
        next_cursor: null,
        items: [
          {
            id: 'ann_1',
            title: 'Notice 1',
            priority: 'normal',
            publisher: 'Team Admin',
            published_at: '2026-12-16T08:00:00Z',
            expires_at: null,
            read_at: null
          }
        ]
      })
    h.api.markTeamAnnouncementRead.mockResolvedValueOnce({
      id: 'ann_1',
      read_at: '2026-12-16T08:00:10Z'
    })

    h.setView(makeAuthenticatedView())
    await vi.advanceTimersByTimeAsync(10)
    expect(h.service.getSnapshot().hasMoreAnnouncements).toBe(true)

    await h.service.loadMoreAnnouncements()
    expect(h.service.getSnapshot().hasMoreAnnouncements).toBe(false)
    expect(h.service.getSnapshot().unreadAnnouncementCount).toBe(1)

    const markResult = await h.service.markAnnouncementRead('ann_1')
    expect(markResult).toEqual({ ok: true, id: 'ann_1', readAt: '2026-12-16T08:00:10Z' })
    expect(h.service.getSnapshot().unreadAnnouncementCount).toBe(0)
    expect(h.service.getSnapshot().announcements[0]?.read_at).toBe('2026-12-16T08:00:10Z')

    h.service.dispose()
  })

  it('uses human displayName for removed skills, deduplicates duplicate local receipts by highest version, and recovers from 403 seat errors', async () => {
    const h = makeHarness(tempRoot)
    const dupOlder = createSkillDir(
      tempRoot,
      'workflow-helper',
      makeReceipt('skl_dup', 'workflow-helper', '1.0.0'),
      { dirSuffix: 'older', displayName: 'Workflow Helper' }
    )
    const dupNewer = createSkillDir(
      tempRoot,
      'workflow-helper',
      makeReceipt('skl_dup', 'workflow-helper', '1.2.0'),
      { dirSuffix: 'newer', displayName: 'Workflow Helper' }
    )
    const removedSkill = createSkillDir(
      tempRoot,
      'archived-module',
      makeReceipt('skl_removed', 'archived-module', '2.0.0'),
      { displayName: 'Archived Module' }
    )
    h.setLocalSkills([dupOlder, dupNewer, removedSkill])

    h.api.syncTeamNotifications.mockResolvedValueOnce({
      enabled: true,
      server_time: '2026-12-16T08:00:00Z',
      announcement_revision: '0',
      skills_revision: '3',
      skills_enabled: true
    })
    h.api.listTeamAnnouncements.mockResolvedValue({
      announcement_revision: '0',
      server_time: '2026-12-16T08:00:00Z',
      unread_count: 0,
      next_expiry_at: null,
      next_cursor: null,
      items: []
    })
    h.teamSkill.mockResolvedValueOnce({
      items: [
        {
          id: 'skl_dup',
          skill_name: 'workflow-helper',
          display_name: 'Workflow Helper',
          version: '1.2.0',
          changelog: '',
          updated_at: '2026-12-16T07:50:00Z',
          owner_id: 'usr_owner',
          can_update: false,
          content_sha256: 'b'.repeat(64),
          descriptor_sha256: 'c'.repeat(64),
          sha256: 'a'.repeat(64),
          code: 'ABCDEFGH',
          size_bytes: 100
        }
      ]
    })

    h.setView(makeAuthenticatedView())
    await h.service.refresh()

    const initial = h.service.getSnapshot()
    // Duplicate receipt at 1.2.0 matches remote 1.2.0, so no false update is reported;
    // removed skill uses displayName ("Archived Module") instead of kebab-case slug.
    expect(initial.skillChanges).toHaveLength(1)
    expect(initial.skillChanges[0]).toMatchObject({
      kind: 'removed',
      skillId: 'skl_removed',
      displayName: 'Archived Module'
    })

    // Seat revocation returns 403 -> clears snapshot with higher monotonic revision and triggers onAuthBlocked.
    const revisionBeforeBlock = initial.revision
    h.api.syncTeamNotifications.mockRejectedValueOnce(
      new TeamApiError('seat-required', 'seat required', 403, 'SEAT_REQUIRED')
    )
    await vi.advanceTimersByTimeAsync(10_000)
    expect(h.onAuthBlocked).toHaveBeenCalledTimes(1)
    const blockedSnap = h.service.getSnapshot()
    expect(blockedSnap.status).toBe('idle')
    expect(blockedSnap.revision).toBeGreaterThan(revisionBeforeBlock)

    // TeamAccountOwner transitions to blocked, then later back to authenticated when seat is restored.
    h.setView({ state: 'blocked', serverUrl: 'https://team.example.com' })
    h.api.syncTeamNotifications.mockResolvedValueOnce({
      enabled: true,
      server_time: '2026-12-16T08:02:00Z',
      announcement_revision: '0',
      skills_revision: '3',
      skills_enabled: false
    })
    h.setView(makeAuthenticatedView())
    await vi.advanceTimersByTimeAsync(10)
    expect(h.service.getSnapshot().status).toBe('ready')

    h.service.dispose()
  })

  it('uses server clock offset for local expiry filtering and preserves unread count across unloaded pages', async () => {
    // Client local clock is 10 minutes behind server_time.
    const skewedClientNowMs = Date.parse('2026-12-16T07:50:00Z')
    const h = makeHarness(tempRoot, skewedClientNowMs)

    h.api.syncTeamNotifications.mockResolvedValue({
      enabled: true,
      server_time: '2026-12-16T08:00:00Z',
      announcement_revision: '1',
      skills_revision: '0',
      skills_enabled: false
    })
    h.api.listTeamAnnouncements
      .mockResolvedValueOnce({
        announcement_revision: '1',
        server_time: '2026-12-16T08:00:00Z',
        unread_count: 5,
        next_expiry_at: '2026-12-16T08:00:04Z',
        next_cursor: 'cursor_page_2',
        items: [
          {
            id: 'ann_expiring',
            title: 'Expiring Notice',
            priority: 'normal',
            publisher: 'Team Admin',
            published_at: '2026-12-16T07:00:00Z',
            expires_at: '2026-12-16T08:00:04Z',
            read_at: null
          },
          {
            id: 'ann_active',
            title: 'Active Notice',
            priority: 'normal',
            publisher: 'Team Admin',
            published_at: '2026-12-16T07:30:00Z',
            expires_at: null,
            read_at: null
          }
        ]
      })
      // Keep the background refresh pending briefly so we can inspect the immediate local expiry state.
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            setTimeout(() => {
              resolve({
                announcement_revision: '2',
                server_time: '2026-12-16T08:00:05Z',
                unread_count: 4,
                next_expiry_at: null,
                next_cursor: 'cursor_page_2_v2',
                items: [
                  {
                    id: 'ann_active',
                    title: 'Active Notice',
                    priority: 'normal',
                    publisher: 'Team Admin',
                    published_at: '2026-12-16T07:30:00Z',
                    expires_at: null,
                    read_at: null
                  }
                ]
              })
            }, 500)
          })
      )

    h.setView(makeAuthenticatedView())
    await vi.advanceTimersByTimeAsync(10)
    expect(h.service.getSnapshot().unreadAnnouncementCount).toBe(5)

    // Advance 4.3s on client monotonic time; estimated server clock reaches 08:00:04.310Z.
    h.advanceClockMs(4_300)
    await vi.advanceTimersByTimeAsync(4_300)

    const rightAfterExpiry = h.service.getSnapshot()
    expect(rightAfterExpiry.announcements.map((a) => a.id)).toEqual(['ann_active'])
    // Decrements only the 1 expired unread item (5 -> 4), keeping unloaded pages' unread items intact.
    expect(rightAfterExpiry.unreadAnnouncementCount).toBe(4)

    await vi.advanceTimersByTimeAsync(600)
    h.service.dispose()
  })

  it('resets baseline silently after disabled recovery and re-arms 30-minute probe after suspend/resume', async () => {
    const h = makeHarness(tempRoot)
    h.api.syncTeamNotifications.mockResolvedValueOnce({ enabled: false }).mockResolvedValueOnce({
      enabled: true,
      server_time: '2026-12-16T08:30:00Z',
      announcement_revision: '4',
      skills_revision: '0',
      skills_enabled: false
    })
    h.api.listTeamAnnouncements.mockResolvedValueOnce({
      announcement_revision: '4',
      server_time: '2026-12-16T08:30:00Z',
      unread_count: 1,
      next_expiry_at: null,
      next_cursor: null,
      items: [
        {
          id: 'ann_existing',
          title: 'Existing Important Notice',
          priority: 'important',
          publisher: 'Team Admin',
          published_at: '2026-12-16T08:10:00Z',
          expires_at: null,
          read_at: null
        }
      ]
    })

    h.setView(makeAuthenticatedView())
    await vi.advanceTimersByTimeAsync(10)
    expect(h.service.getSnapshot().status).toBe('disabled')

    // Suspend clears timers; resuming from suspend while disabled must re-arm the 30m probe without immediate burst.
    h.setActivity({ foreground: true, suspended: true })
    h.setActivity({ foreground: true, suspended: false })
    expect(h.api.syncTeamNotifications).toHaveBeenCalledTimes(1)

    await vi.advanceTimersByTimeAsync(30 * 60_000 + 1_000)
    expect(h.api.syncTeamNotifications).toHaveBeenCalledTimes(2)
    const recovered = h.service.getSnapshot()
    expect(recovered.status).toBe('ready')
    // Recovery from disabled state re-establishes baseline silently without firing a live toast.
    expect(recovered.notice).toBeUndefined()

    h.service.dispose()
  })

  it('suppresses historical skill_uploaded/case_shared notices on baseline and emits notices for subsequent arrivals', async () => {
    const h = makeHarness(tempRoot)
    h.api.syncTeamNotifications
      .mockResolvedValueOnce({
        enabled: true,
        server_time: '2026-12-16T08:00:00Z',
        announcement_revision: '1',
        skills_revision: '0',
        skills_enabled: false
      })
      .mockResolvedValueOnce({
        enabled: true,
        server_time: '2026-12-16T08:00:15Z',
        announcement_revision: '2',
        skills_revision: '0',
        skills_enabled: false
      })
    h.api.listTeamAnnouncements
      .mockResolvedValueOnce({
        announcement_revision: '1',
        server_time: '2026-12-16T08:00:00Z',
        unread_count: 1,
        next_expiry_at: null,
        next_cursor: null,
        items: [
          {
            id: 'ann_hist_skill',
            kind: 'skill_uploaded',
            target_id: 'skl_old',
            target_name: 'Legacy Skill',
            title: 'New team skill: Legacy Skill',
            priority: 'normal',
            publisher: 'Teammate A',
            published_at: '2026-12-16T07:00:00Z',
            expires_at: null,
            read_at: null
          }
        ]
      })
      .mockResolvedValueOnce({
        announcement_revision: '2',
        server_time: '2026-12-16T08:00:15Z',
        unread_count: 3,
        next_expiry_at: null,
        next_cursor: null,
        items: [
          {
            id: 'ann_new_case',
            kind: 'case_shared',
            target_id: 'case_99',
            target_name: 'Sample Case Study',
            title: 'New team case: Sample Case Study',
            priority: 'normal',
            publisher: 'Teammate B',
            published_at: '2026-12-16T08:00:12Z',
            expires_at: null,
            read_at: null
          },
          {
            id: 'ann_new_skill',
            kind: 'skill_uploaded',
            target_id: 'skl_99',
            target_name: 'Fresh Helper Skill',
            title: 'New team skill: Fresh Helper Skill',
            priority: 'normal',
            publisher: 'Teammate A',
            published_at: '2026-12-16T08:00:11Z',
            expires_at: null,
            read_at: null
          },
          {
            id: 'ann_hist_skill',
            kind: 'skill_uploaded',
            target_id: 'skl_old',
            target_name: 'Legacy Skill',
            title: 'New team skill: Legacy Skill',
            priority: 'normal',
            publisher: 'Teammate A',
            published_at: '2026-12-16T07:00:00Z',
            expires_at: null,
            read_at: null
          }
        ]
      })

    h.setView(makeAuthenticatedView())
    await vi.advanceTimersByTimeAsync(10)
    const first = h.service.getSnapshot()
    expect(first.hasBadgeDot).toBe(true)
    expect(first.notice).toBeUndefined()

    await vi.advanceTimersByTimeAsync(11_000)
    const second = h.service.getSnapshot()
    expect(second.notice).toMatchObject({
      importantAnnouncementCount: 0,
      newSkillCount: 1,
      newCaseCount: 1,
      firstNewSkillName: 'Fresh Helper Skill',
      firstNewCaseName: 'Sample Case Study'
    })

    h.service.dispose()
  })

  it('clears pending skill update/removed badge immediately when a local team skill is uninstalled', async () => {
    const h = makeHarness(tempRoot)
    const installed = createSkillDir(
      tempRoot,
      'sample-skill-a',
      makeReceipt('skl_a', 'sample-skill-a', '1.0.0'),
      { displayName: 'Sample Skill A' }
    )
    h.setLocalSkills([installed])

    h.api.syncTeamNotifications.mockResolvedValue({
      enabled: true,
      server_time: '2026-12-16T08:00:00Z',
      announcement_revision: '0',
      skills_revision: '2',
      skills_enabled: true
    })
    h.api.listTeamAnnouncements.mockResolvedValue({
      announcement_revision: '0',
      server_time: '2026-12-16T08:00:00Z',
      unread_count: 0,
      next_expiry_at: null,
      next_cursor: null,
      items: []
    })
    h.teamSkill.mockResolvedValue({
      items: [
        {
          id: 'skl_a',
          skill_name: 'sample-skill-a',
          display_name: 'Sample Skill A',
          version: '2.0.0',
          changelog: 'Major release',
          updated_at: '2026-12-16T07:55:00Z',
          owner_id: 'usr_owner',
          can_update: false,
          content_sha256: 'b'.repeat(64),
          descriptor_sha256: 'c'.repeat(64),
          sha256: 'a'.repeat(64),
          code: 'ABCDEFGH',
          size_bytes: 100
        }
      ]
    })

    h.setView(makeAuthenticatedView())
    await h.service.refresh()

    expect(h.service.getSnapshot().skillChanges).toHaveLength(1)
    expect(h.service.getSnapshot().hasBadgeDot).toBe(true)

    // User uninstalls the local skill while online -> handleLocalSkillsChanged rechecks immediately without extra sync poll.
    h.setLocalSkills([])
    h.service.handleLocalSkillsChanged()
    await vi.advanceTimersByTimeAsync(10)

    expect(h.service.getSnapshot().skillChanges).toHaveLength(0)
    expect(h.service.getSnapshot().hasBadgeDot).toBe(false)
    h.service.dispose()
  })

  it('normalizes unknown future announcement kind and priority values for forward compatibility', () => {
    const parsed = teamAnnouncementListResponseSchema.parse({
      announcement_revision: '9',
      server_time: '2026-12-16T09:00:00Z',
      unread_count: 1,
      next_expiry_at: null,
      next_cursor: null,
      items: [
        {
          id: 'ann_future',
          kind: 'literature_shared',
          target_id: 'lit_1',
          target_name: 'Paper Pack',
          title: 'New shared literature: Paper Pack',
          priority: 'urgent_future',
          publisher: 'Teammate C',
          published_at: '2026-12-16T08:59:00Z',
          expires_at: null,
          read_at: null
        }
      ]
    })
    expect(parsed.items[0]?.kind).toBe('announcement')
    expect(parsed.items[0]?.priority).toBe('normal')
  })

  it('does not fire false live toasts for historical Page 2+ items or mid-flight baseline races, and treats 403 as terminal', async () => {
    const h = makeHarness(tempRoot)
    const installed = createSkillDir(
      tempRoot,
      'sample-skill-b',
      makeReceipt('skl_b', 'sample-skill-b', '1.0.0'),
      { displayName: 'Sample Skill B' }
    )
    h.setLocalSkills([installed])

    h.api.syncTeamNotifications.mockResolvedValue({
      enabled: true,
      server_time: '2026-12-16T08:00:00Z',
      announcement_revision: '1',
      skills_revision: '2',
      skills_enabled: true
    })
    h.api.listTeamAnnouncements
      .mockResolvedValueOnce({
        announcement_revision: '1',
        server_time: '2026-12-16T08:00:00Z',
        unread_count: 2,
        next_expiry_at: null,
        next_cursor: 'cursor_p2',
        items: [
          {
            id: 'ann_p1',
            kind: 'announcement',
            title: 'Page 1 Notice',
            priority: 'important',
            publisher: 'Team Admin',
            published_at: '2026-12-16T07:50:00Z',
            expires_at: null,
            read_at: null
          }
        ]
      })
      .mockResolvedValueOnce({
        announcement_revision: '1',
        server_time: '2026-12-16T08:00:01Z',
        unread_count: 2,
        next_expiry_at: null,
        next_cursor: null,
        items: [
          {
            id: 'ann_p2_old',
            kind: 'skill_uploaded',
            target_id: 'skl_old',
            target_name: 'Historical Skill',
            title: 'New team skill: Historical Skill',
            priority: 'normal',
            publisher: 'Teammate A',
            published_at: '2026-12-16T07:00:00Z',
            expires_at: null,
            read_at: null
          }
        ]
      })

    // First lookup triggers mid-flight localCatalogSeq bump -> must NOT seal skill baseline on []
    let firstLookup = true
    h.teamSkill.mockImplementation(async () => {
      if (firstLookup) {
        firstLookup = false
        h.service.handleLocalSkillsChanged()
      }
      return {
        items: [
          {
            id: 'skl_b',
            skill_name: 'sample-skill-b',
            display_name: 'Sample Skill B',
            version: '1.5.0',
            changelog: 'Initial baseline update',
            updated_at: '2026-12-16T07:40:00Z',
            owner_id: 'usr_owner',
            can_update: false,
            content_sha256: 'b'.repeat(64),
            descriptor_sha256: 'c'.repeat(64),
            sha256: 'a'.repeat(64),
            code: 'ABCDEFGH',
            size_bytes: 100
          }
        ]
      }
    })

    h.setView(makeAuthenticatedView())
    await h.service.refresh()
    // Mid-flight catalog mutation skipped sealing baseline on []; advancing triggers the rerun
    // which establishes baseline silently with zero false startup notice.
    expect(h.service.getSnapshot().skillChanges).toHaveLength(0)
    expect(h.service.getSnapshot().notice).toBeUndefined()
    await vi.advanceTimersByTimeAsync(200)
    await vi.waitFor(() => {
      expect(h.service.getSnapshot().skillChanges).toHaveLength(1)
    })
    expect(h.service.getSnapshot().notice).toBeUndefined()

    // Load Page 2 and run next 10s poll -> historical Page 2 item must NOT trigger a false live toast!
    await h.service.loadMoreAnnouncements()
    await vi.advanceTimersByTimeAsync(11_000)
    expect(h.service.getSnapshot().announcements.map((a) => a.id)).toEqual(['ann_p1', 'ann_p2_old'])
    expect(h.service.getSnapshot().notice).toBeUndefined()

    // Generic 403 NO_ORGANIZATION clears session and invokes onAuthBlocked.
    h.api.syncTeamNotifications.mockRejectedValueOnce(
      new TeamApiError('server-error', 'no organization', 403, 'NO_ORGANIZATION')
    )
    await vi.advanceTimersByTimeAsync(11_000)
    expect(h.onAuthBlocked).toHaveBeenCalledTimes(1)
    expect(h.service.getSnapshot().status).toBe('idle')

    h.service.dispose()
  })

  it('uses SSE stream push to relax fallback polling to 10m, wakes immediately on sync events, and handles 304 ETag responses', async () => {
    const h = makeHarness(tempRoot)

    let activeHandlers: { onReady: () => void; onSync: () => void } | undefined
    let activeStreamSignal: AbortSignal | undefined
    const conditionalSync =
      vi.fn<
        (
          serverUrl: string,
          token: string,
          options?: { ifNoneMatch?: string; signal?: AbortSignal }
        ) => Promise<
          | { notModified: true; etag?: string }
          | { notModified: false; sync: TeamSyncResponse; etag?: string }
        >
      >()
    const streamNotifications = vi.fn(
      (
        _serverUrl: string,
        _token: string,
        handlers: { onReady: () => void; onSync: () => void },
        signal: AbortSignal
      ) =>
        new Promise<void>((_resolve, reject) => {
          activeHandlers = handlers
          activeStreamSignal = signal
          signal.addEventListener(
            'abort',
            () => reject(new TeamApiError('cancelled', 'stream aborted')),
            { once: true }
          )
        })
    )

    Object.assign(h.api, {
      syncTeamNotificationsConditional: conditionalSync,
      streamTeamNotifications: streamNotifications
    })

    conditionalSync.mockResolvedValueOnce({
      notModified: false,
      etag: 'W/"1-0-true"',
      sync: {
        enabled: true,
        server_time: '2026-12-16T08:00:00Z',
        announcement_revision: '1',
        skills_revision: '0',
        skills_enabled: true
      }
    })
    h.api.listTeamAnnouncements.mockResolvedValueOnce({
      announcement_revision: '1',
      server_time: '2026-12-16T08:00:00Z',
      unread_count: 0,
      next_expiry_at: null,
      next_cursor: null,
      items: []
    })

    h.setView(makeAuthenticatedView())
    await vi.advanceTimersByTimeAsync(10)
    expect(conditionalSync).toHaveBeenCalledTimes(1)
    expect(streamNotifications).toHaveBeenCalledTimes(1)

    // SSE emits ready -> fallback poll relaxes from 10s to 10m (0 polls during 2 minutes of idle time)
    activeHandlers?.onReady()
    await vi.advanceTimersByTimeAsync(120_000)
    expect(conditionalSync).toHaveBeenCalledTimes(1)

    // Spurious or unaffected org broadcast wakes SSE -> If-None-Match matches -> 304 Not Modified skips list fetch
    conditionalSync.mockResolvedValueOnce({
      notModified: true,
      etag: 'W/"1-0-true"'
    })
    activeHandlers?.onSync()
    await vi.advanceTimersByTimeAsync(100)
    expect(conditionalSync).toHaveBeenCalledTimes(2)
    expect(conditionalSync.mock.calls[1]?.[2]?.ifNoneMatch).toBe('W/"1-0-true"')
    expect(h.api.listTeamAnnouncements).toHaveBeenCalledTimes(1)

    // Real important broadcast arrives over SSE -> wakes within ~80ms and emits live notice
    conditionalSync.mockResolvedValueOnce({
      notModified: false,
      etag: 'W/"2-0-true"',
      sync: {
        enabled: true,
        server_time: '2026-12-16T08:02:10Z',
        announcement_revision: '2',
        skills_revision: '0',
        skills_enabled: true
      }
    })
    h.api.listTeamAnnouncements.mockResolvedValueOnce({
      announcement_revision: '2',
      server_time: '2026-12-16T08:02:10Z',
      unread_count: 1,
      next_expiry_at: null,
      next_cursor: null,
      items: [
        {
          id: 'ann_sse_live',
          kind: 'announcement',
          title: 'Urgent Cluster Notice',
          priority: 'important',
          publisher: 'Team Admin',
          published_at: '2026-12-16T08:02:10Z',
          expires_at: null,
          read_at: null
        }
      ]
    })
    activeHandlers?.onSync()
    await vi.advanceTimersByTimeAsync(100)
    expect(h.service.getSnapshot().announcements.map((a) => a.id)).toEqual(['ann_sse_live'])
    expect(h.service.getSnapshot().notice?.importantAnnouncementCount).toBe(1)

    // System suspend aborts the active SSE stream immediately
    h.setActivity({ foreground: false, suspended: true })
    expect(activeStreamSignal?.aborted).toBe(true)

    h.service.dispose()
  })

  it('triggers throttled unreachable recovery probes on online and foreground focus events', async () => {
    const h = makeHarness(tempRoot)
    h.setView({
      state: 'unreachable',
      serverUrl: 'https://team.example.com',
      error: { code: 'network' }
    })

    // First online recovery triggers a probe immediately.
    h.service.notifyOnline()
    expect(h.onRecoverUnreachable).toHaveBeenCalledTimes(1)

    // Repeated focus within the 15s throttle window does not spam probes.
    h.setActivity({ foreground: false, suspended: false })
    h.setActivity({ foreground: true, suspended: false })
    expect(h.onRecoverUnreachable).toHaveBeenCalledTimes(1)

    // After the throttle window elapses, foreground focus triggers another probe.
    h.advanceClockMs(16_000)
    h.setActivity({ foreground: false, suspended: false })
    h.setActivity({ foreground: true, suspended: false })
    expect(h.onRecoverUnreachable).toHaveBeenCalledTimes(2)

    h.service.dispose()
  })

  it('respects SSE 429 Retry-After and preserves sync backoff during server outages', async () => {
    const h = makeHarness(tempRoot)

    let streamReject: ((reason?: unknown) => void) | undefined
    const conditionalSync = vi.fn().mockResolvedValueOnce({
      notModified: false as const,
      etag: '"v1"',
      sync: {
        enabled: true,
        server_time: '2026-12-16T08:00:00Z',
        announcement_revision: '1',
        skills_revision: '1',
        skills_enabled: false
      }
    })
    const streamNotifications = vi.fn().mockImplementationOnce(async () => {
      throw new TeamApiError(
        'rate-limited',
        'Too many stream requests',
        429,
        undefined,
        undefined,
        45_000
      )
    })

    Object.assign(h.api, {
      syncTeamNotificationsConditional: conditionalSync,
      streamTeamNotifications: streamNotifications
    })
    h.api.listTeamAnnouncements.mockResolvedValueOnce({
      announcement_revision: '1',
      server_time: '2026-12-16T08:00:00Z',
      unread_count: 0,
      next_expiry_at: null,
      next_cursor: null,
      items: []
    })

    h.setView(makeAuthenticatedView())
    await vi.advanceTimersByTimeAsync(1)
    expect(streamNotifications).toHaveBeenCalledTimes(1)

    // 429 Retry-After (45s + up to 2s jitter; random=0.5 -> 46s) delays stream reconnect beyond 2s default.
    conditionalSync.mockResolvedValue({ notModified: true as const, etag: '"v1"' })
    await vi.advanceTimersByTimeAsync(20_000)
    expect(streamNotifications).toHaveBeenCalledTimes(1)

    streamNotifications.mockImplementationOnce(
      async (_serverUrl, _token, handlers) =>
        await new Promise<void>((_resolve, reject) => {
          streamReject = reject
          handlers.onReady()
        })
    )
    await vi.advanceTimersByTimeAsync(30_000)
    expect(streamNotifications).toHaveBeenCalledTimes(2)

    // Now simulate a server 503 outage during refresh, while the stream also drops with 503.
    const callsBeforeOutage = conditionalSync.mock.calls.length
    conditionalSync.mockRejectedValueOnce(new TeamApiError('server-error', 'Server down', 503))
    await h.service.refresh()
    expect(conditionalSync.mock.calls.length).toBe(callsBeforeOutage + 1)
    expect(h.service.getSnapshot().syncError).toBe(true)

    // Drop the active SSE stream with 503 while syncError is active; backoff (30s) must NOT be reset to 10s.
    streamNotifications.mockRejectedValue(new TeamApiError('server-error', 'Stream down', 503))
    streamReject?.(new TeamApiError('server-error', 'Stream down', 503))
    await vi.advanceTimersByTimeAsync(15_000)
    expect(conditionalSync.mock.calls.length).toBe(callsBeforeOutage + 1)

    // At 30s backoff, sync retries once and recovers.
    conditionalSync.mockResolvedValueOnce({ notModified: true as const, etag: '"v1"' })
    await vi.advanceTimersByTimeAsync(16_000)
    expect(conditionalSync.mock.calls.length).toBe(callsBeforeOutage + 2)
    expect(h.service.getSnapshot().syncError).toBe(false)

    h.service.dispose()
  })

  it('clears ready-state poll timers and schedules the 30-minute probe when disabled outside sync', async () => {
    const h = makeHarness(tempRoot)

    let streamReject: ((reason?: unknown) => void) | undefined
    const conditionalSync = vi.fn().mockResolvedValueOnce({
      notModified: false as const,
      etag: '"v1"',
      sync: {
        enabled: true,
        server_time: '2026-12-16T08:00:00Z',
        announcement_revision: '1',
        skills_revision: '1',
        skills_enabled: false
      }
    })
    const streamNotifications = vi.fn().mockImplementationOnce(
      async (_serverUrl, _token, handlers) =>
        await new Promise<void>((_resolve, reject) => {
          streamReject = reject
          handlers.onReady()
        })
    )

    Object.assign(h.api, {
      syncTeamNotificationsConditional: conditionalSync,
      streamTeamNotifications: streamNotifications
    })
    h.api.listTeamAnnouncements.mockResolvedValueOnce({
      announcement_revision: '1',
      server_time: '2026-12-16T08:00:00Z',
      unread_count: 0,
      next_expiry_at: null,
      next_cursor: null,
      items: []
    })

    h.setView(makeAuthenticatedView())
    await vi.advanceTimersByTimeAsync(1)
    expect(conditionalSync).toHaveBeenCalledTimes(1)
    expect(h.service.getSnapshot().status).toBe('ready')

    // Stream reports NOTIFICATIONS_DISABLED while the 10-minute ready poll timer is armed.
    streamReject?.(
      new TeamApiError('server-error', 'Notifications disabled', 503, 'NOTIFICATIONS_DISABLED')
    )
    await vi.advanceTimersByTimeAsync(1)
    expect(h.service.getSnapshot().status).toBe('disabled')

    // The old 10-minute ready timer must have been cleared: no probe after 20 minutes.
    conditionalSync.mockResolvedValue({
      notModified: false as const,
      etag: '"v2"',
      sync: { enabled: false }
    })
    await vi.advanceTimersByTimeAsync(20 * 60_000)
    expect(conditionalSync).toHaveBeenCalledTimes(1)

    // Around 30 minutes (random=0.5 -> exact 30m), the disabled probe runs once.
    await vi.advanceTimersByTimeAsync(10 * 60_000 + 1_000)
    expect(conditionalSync).toHaveBeenCalledTimes(2)

    h.service.dispose()
  })
})
