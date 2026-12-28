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
  readLocalSkills: ReturnType<typeof vi.fn>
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
  const baseDateNow = Date.now()
  let manualClockOffsetMs = 0
  const currentNow = (): number => initialNowMs + (Date.now() - baseDateNow) + manualClockOffsetMs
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
  const readLocalSkills = vi.fn(async () => localSkills)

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
      organizationLocalSkills: readLocalSkills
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
    now: currentNow,
    random: () => 0.5
  })

  return {
    tempRoot,
    service,
    api,
    teamSkill,
    readLocalSkills,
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
      manualClockOffsetMs += deltaMs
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

  const syncState = (revision: string, skillsEnabled = false): TeamSyncResponse => ({
    enabled: true,
    server_time: '2026-12-16T08:00:00Z',
    announcement_revision: revision,
    skills_revision: '0',
    skills_enabled: skillsEnabled
  })

  const announcementPage = (revision: string, id: string): TeamAnnouncementListResponse => ({
    announcement_revision: revision,
    server_time: '2026-12-16T08:00:00Z',
    unread_count: 1,
    next_expiry_at: null,
    next_cursor: null,
    items: [
      {
        id,
        title: id,
        priority: 'important',
        publisher: 'Admin',
        published_at: '2026-12-16T07:00:00Z',
        expires_at: null,
        read_at: null
      }
    ]
  })

  it('rejects a delayed read for another account or an earlier login of the same account', async () => {
    const h = makeHarness(tempRoot)
    h.api.syncTeamNotifications.mockResolvedValue(syncState('1'))
    h.api.listTeamAnnouncements.mockResolvedValue(announcementPage('1', 'broadcast'))
    h.setView(makeAuthenticatedView())
    await vi.advanceTimersByTimeAsync(10)
    const original = h.service.getSnapshot().connectionKey
    for (const accountId of ['usr_2', 'usr_1']) {
      h.setView(makeAuthenticatedView({ accountId }), 2)
      await vi.advanceTimersByTimeAsync(10)
      expect(h.service.getSnapshot().status).toBe('ready')
      expect(await h.service.markAnnouncementRead('broadcast', original)).toEqual({
        ok: false,
        code: 'session-changed'
      })
      expect(h.api.markTeamAnnouncementRead).not.toHaveBeenCalled()
    }
    h.service.dispose()
  })

  it('accepts a rollback only when sync and the new first page agree, and seeds a silent baseline', async () => {
    const h = makeHarness(tempRoot)
    h.api.syncTeamNotifications
      .mockResolvedValueOnce(syncState('50'))
      .mockResolvedValue(syncState('4'))
    h.api.listTeamAnnouncements
      .mockResolvedValueOnce(announcementPage('50', 'old'))
      .mockResolvedValueOnce(announcementPage('3', 'stale'))
      .mockResolvedValueOnce(announcementPage('4', 'restored'))
    h.setView(makeAuthenticatedView())
    await vi.advanceTimersByTimeAsync(10_010)
    expect(h.service.getSnapshot().announcementRevision).toBe('50')
    const snapshot = await h.service.refresh()
    expect(snapshot.announcementRevision).toBe('4')
    expect(snapshot.announcements.map((item) => item.id)).toEqual(['restored'])
    expect(snapshot.notice).toBeUndefined()
    h.service.dispose()
  })

  it('replaces a stale pagination cursor when an unseen announcement expires without a revision bump', async () => {
    const h = makeHarness(tempRoot)
    const boundary = '2026-12-16T08:00:02Z'
    h.api.syncTeamNotifications.mockResolvedValue(syncState('3'))
    h.api.listTeamAnnouncements
      .mockResolvedValueOnce({
        ...announcementPage('3', 'a'),
        next_cursor: 'p2',
        next_expiry_at: boundary
      })
      .mockResolvedValueOnce({
        ...announcementPage('3', 'b'),
        next_cursor: 'p3-before-expiry',
        next_expiry_at: boundary
      })
      .mockResolvedValueOnce({
        ...announcementPage('3', 'a'),
        server_time: '2026-12-16T08:00:03Z',
        next_cursor: 'p2-new'
      })
      .mockResolvedValueOnce(announcementPage('3', 'b'))
    h.setView(makeAuthenticatedView())
    await vi.advanceTimersByTimeAsync(10)
    await h.service.loadMoreAnnouncements()
    await vi.advanceTimersByTimeAsync(2_500)
    await h.service.loadMoreAnnouncements()
    expect(h.api.listTeamAnnouncements.mock.calls[3]?.[2]?.cursor).toBe('p2-new')
    expect(h.service.getSnapshot().announcements.map((item) => item.id)).toEqual(['a', 'b'])
    h.service.dispose()
  })

  it('defers skill catalog lookups during suspend and reconciles once on resume', async () => {
    const h = makeHarness(tempRoot)
    h.api.syncTeamNotifications.mockResolvedValue(syncState('1', true))
    h.api.listTeamAnnouncements.mockResolvedValue(announcementPage('1', 'a'))
    h.setView(makeAuthenticatedView())
    await vi.advanceTimersByTimeAsync(10)
    h.readLocalSkills.mockClear()
    h.setActivity({ foreground: false, suspended: true })
    h.setLocalSkills([createSkillDir(tempRoot, 'abc', makeReceipt('skl_a', 'abc'))])
    h.teamSkill.mockResolvedValue({ items: [] })
    h.service.handleLocalSkillsChanged()
    h.service.handleLocalSkillsChanged()
    await vi.advanceTimersByTimeAsync(10_000)
    expect(h.readLocalSkills).not.toHaveBeenCalled()
    expect(h.teamSkill).not.toHaveBeenCalled()
    h.setActivity({ foreground: true, suspended: false })
    await vi.advanceTimersByTimeAsync(200)
    await vi.waitFor(() => expect(h.teamSkill).toHaveBeenCalledTimes(1))
    expect(h.api.syncTeamNotifications).toHaveBeenCalledTimes(2)
    h.service.dispose()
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
    h.service.acknowledgeSkillChanges(
      afterRetry.unseenSkillChangeKeys,
      h.service.getSnapshot().connectionKey
    )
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

    const markResult = await h.service.markAnnouncementRead(
      'ann_1',
      h.service.getSnapshot().connectionKey
    )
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
    await vi.waitFor(() => {
      expect(h.service.getSnapshot().status).toBe('ready')
      expect(h.service.getSnapshot().syncing).toBe(false)
    })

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

    // Advance 4.3s on fake timers (which also advances the bound business clock);
    // estimated server clock reaches 08:00:04.310Z.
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

  it('keeps skill_uploaded and case_shared notifications badge-only while emitting live notice only for important announcements', async () => {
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
      .mockResolvedValueOnce({
        enabled: true,
        server_time: '2026-12-16T08:00:30Z',
        announcement_revision: '3',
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
        unread_count: 4,
        next_expiry_at: null,
        next_cursor: null,
        items: [
          {
            id: 'ann_normal_only',
            kind: 'announcement',
            title: 'Routine Notice',
            priority: 'normal',
            publisher: 'Team Admin',
            published_at: '2026-12-16T08:00:13Z',
            expires_at: null,
            read_at: null
          },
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
      .mockResolvedValueOnce({
        announcement_revision: '3',
        server_time: '2026-12-16T08:00:30Z',
        unread_count: 5,
        next_expiry_at: null,
        next_cursor: null,
        items: [
          {
            id: 'ann_important_live',
            kind: 'announcement',
            title: 'Urgent Cluster Maintenance',
            priority: 'important',
            publisher: 'Team Admin',
            published_at: '2026-12-16T08:00:25Z',
            expires_at: null,
            read_at: null
          },
          {
            id: 'ann_normal_only',
            kind: 'announcement',
            title: 'Routine Notice',
            priority: 'normal',
            publisher: 'Team Admin',
            published_at: '2026-12-16T08:00:13Z',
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

    // Normal announcements, skill_uploaded, and case_shared update list & badge dot without emitting latestNotice.
    await vi.advanceTimersByTimeAsync(11_000)
    const second = h.service.getSnapshot()
    expect(second.hasBadgeDot).toBe(true)
    expect(second.unreadAnnouncementCount).toBe(4)
    expect(second.notice).toBeUndefined()

    // Important announcement emits latestNotice cleanly with only importantAnnouncementCount populated.
    await vi.advanceTimersByTimeAsync(11_000)
    const third = h.service.getSnapshot()
    expect(third.notice).toMatchObject({
      importantAnnouncementCount: 1,
      newSkillCount: 0,
      newCaseCount: 0,
      skillUpdateCount: 0,
      skillRemovedCount: 0,
      firstAnnouncementTitle: 'Urgent Cluster Maintenance'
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
    // Mid-flight catalog mutation skipped sealing baseline on [] and refresh() automatically ran
    // the clean follow-up cycle, establishing baseline silently with zero false startup notice.
    expect(h.teamSkill).toHaveBeenCalledTimes(2)
    expect(h.service.getSnapshot().skillChanges).toHaveLength(1)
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

    // First SSE ready triggers one lightweight conditional 304 reconciliation (closing the gap
    // between initial REST sync and SSE subscription), then fallback polling relaxes to 10m.
    conditionalSync.mockResolvedValueOnce({
      notModified: true,
      etag: 'W/"1-0-true"'
    })
    activeHandlers?.onReady()
    await vi.advanceTimersByTimeAsync(120_000)
    expect(conditionalSync).toHaveBeenCalledTimes(2)
    expect(conditionalSync.mock.calls[1]?.[2]?.ifNoneMatch).toBe('W/"1-0-true"')

    // Spurious or unaffected org broadcast wakes SSE -> If-None-Match matches -> 304 Not Modified skips list fetch
    conditionalSync.mockResolvedValueOnce({
      notModified: true,
      etag: 'W/"1-0-true"'
    })
    activeHandlers?.onSync()
    await vi.advanceTimersByTimeAsync(100)
    expect(conditionalSync).toHaveBeenCalledTimes(3)
    expect(conditionalSync.mock.calls[2]?.[2]?.ifNoneMatch).toBe('W/"1-0-true"')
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

  it('keeps /sync backoff across repeated successful SSE reconnects during a 503 outage', async () => {
    const h = makeHarness(tempRoot)
    const sync = vi
      .fn()
      .mockResolvedValueOnce({
        notModified: false,
        etag: '"v1"',
        sync: {
          enabled: true,
          server_time: '2026-12-16T08:00:00Z',
          announcement_revision: '1',
          skills_revision: '0',
          skills_enabled: false
        }
      })
      .mockRejectedValue(new TeamApiError('server-error', 'Unavailable', 503))
    h.api.listTeamAnnouncements.mockResolvedValue({
      announcement_revision: '1',
      server_time: '2026-12-16T08:00:00Z',
      unread_count: 0,
      next_expiry_at: null,
      next_cursor: null,
      items: []
    })
    const stream = vi.fn(
      (_url: string, _token: string, handlers: { onReady: () => void }) =>
        new Promise<void>((_resolve, reject) => {
          handlers.onReady()
          setTimeout(() => reject(new TeamApiError('network', 'Stream dropped')), 1_000)
        })
    )
    Object.assign(h.api, {
      syncTeamNotificationsConditional: sync,
      streamTeamNotifications: stream
    })

    h.setView(makeAuthenticatedView())
    // Initial sync succeeds. The first ready reconciliation fails at 80ms.
    await vi.advanceTimersByTimeAsync(29_200)
    expect(stream).toHaveBeenCalledTimes(10)
    expect(sync).toHaveBeenCalledTimes(2)
    expect(h.service.getSnapshot().syncError).toBe(true)

    // Each ready coinciding with a retry must produce only one request.
    await vi.advanceTimersByTimeAsync(879)
    expect(sync).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(1)
    expect(sync).toHaveBeenCalledTimes(3)
    await vi.advanceTimersByTimeAsync(59_999)
    expect(sync).toHaveBeenCalledTimes(3)
    sync.mockResolvedValueOnce({ notModified: true, etag: '"v1"' })
    await vi.advanceTimersByTimeAsync(1)
    expect(sync).toHaveBeenCalledTimes(4)
    expect(h.service.getSnapshot().syncError).toBe(false)
    h.service.dispose()
  })

  it('allows manual refresh during network backoff and resumes automatic sync on success', async () => {
    const h = makeHarness(tempRoot)
    h.api.syncTeamNotifications
      .mockRejectedValueOnce(new TeamApiError('network', 'Offline'))
      .mockResolvedValue({
        enabled: true,
        server_time: '2026-12-16T08:00:00Z',
        announcement_revision: '1',
        skills_revision: '0',
        skills_enabled: false
      })
    h.api.listTeamAnnouncements.mockResolvedValue({
      announcement_revision: '1',
      server_time: '2026-12-16T08:00:00Z',
      unread_count: 0,
      next_expiry_at: null,
      next_cursor: null,
      items: []
    })

    h.setView(makeAuthenticatedView())
    await vi.advanceTimersByTimeAsync(10)
    h.service.notifyOnline()
    await vi.advanceTimersByTimeAsync(200)
    expect(h.api.syncTeamNotifications).toHaveBeenCalledTimes(1)

    const snapshot = await h.service.refresh()
    expect(h.api.syncTeamNotifications).toHaveBeenCalledTimes(2)
    expect(snapshot.syncError).toBe(false)
    h.service.notifyOnline()
    await vi.advanceTimersByTimeAsync(200)
    expect(h.api.syncTeamNotifications).toHaveBeenCalledTimes(3)
    h.service.dispose()
  })

  it('preserves failure backoff across temporary disconnects but isolates accounts', async () => {
    const h = makeHarness(tempRoot)
    h.api.syncTeamNotifications.mockRejectedValue(new TeamApiError('server-error', 'Down', 503))
    h.setView(makeAuthenticatedView())
    await vi.advanceTimersByTimeAsync(10)
    expect(h.api.syncTeamNotifications).toHaveBeenCalledTimes(1)

    h.setView({ state: 'unreachable', serverUrl: 'https://team.example.com' })
    h.setView(makeAuthenticatedView())
    await vi.advanceTimersByTimeAsync(1_000)
    expect(h.api.syncTeamNotifications).toHaveBeenCalledTimes(1)

    h.setView(makeAuthenticatedView({ accountId: 'usr_2' }))
    await vi.advanceTimersByTimeAsync(10)
    expect(h.api.syncTeamNotifications).toHaveBeenCalledTimes(2)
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

  it('prevents tight loops on /sync 403 when account check stays authenticated and isolates /stream 403 from REST polling', async () => {
    const h = makeHarness(tempRoot)
    const authView = makeAuthenticatedView()
    // Simulate team.check() succeeding and re-publishing authenticated for the same connection.
    h.onAuthBlocked.mockImplementation(() => {
      h.setView({ ...authView })
    })

    h.api.syncTeamNotifications
      .mockRejectedValueOnce(new TeamApiError('server-error', 'forbidden', 403, 'FORBIDDEN'))
      .mockRejectedValueOnce(new TeamApiError('server-error', 'forbidden', 403, 'FORBIDDEN'))
      .mockResolvedValue({
        enabled: true,
        server_time: '2026-12-16T08:02:00Z',
        announcement_revision: '1',
        skills_revision: '0',
        skills_enabled: false
      })
    h.api.listTeamAnnouncements.mockResolvedValue({
      announcement_revision: '1',
      server_time: '2026-12-16T08:02:00Z',
      unread_count: 0,
      next_expiry_at: null,
      next_cursor: null,
      items: []
    })

    const streamNotifications = vi
      .fn()
      .mockRejectedValue(new TeamApiError('server-error', 'stream forbidden', 403, 'FORBIDDEN'))
    Object.assign(h.api, { streamTeamNotifications: streamNotifications })

    h.setView(authView)
    await vi.advanceTimersByTimeAsync(500)
    // First 403 triggers exactly 1 account check and does NOT loop tightly.
    expect(h.api.syncTeamNotifications).toHaveBeenCalledTimes(1)
    expect(h.onAuthBlocked).toHaveBeenCalledTimes(1)
    expect(h.service.getSnapshot().status).toBe('idle')

    // After 30s backoff, second 403 does NOT trigger another account check and backs off to 60s.
    await vi.advanceTimersByTimeAsync(30_000)
    expect(h.api.syncTeamNotifications).toHaveBeenCalledTimes(2)
    expect(h.onAuthBlocked).toHaveBeenCalledTimes(1)

    await vi.advanceTimersByTimeAsync(45_000)
    expect(h.api.syncTeamNotifications).toHaveBeenCalledTimes(2)

    // After 60s total backoff, REST recovers to ready and starts SSE.
    await vi.advanceTimersByTimeAsync(16_000)
    expect(h.api.syncTeamNotifications).toHaveBeenCalledTimes(3)
    expect(h.service.getSnapshot().status).toBe('ready')
    expect(streamNotifications).toHaveBeenCalledTimes(1)
    // SSE 403 triggered at most 1 bounded account check after REST recovery cleared previous flag.
    expect(h.onAuthBlocked).toHaveBeenCalledTimes(2)

    // REST continues normal 10s polling while SSE stays in its own 30s forbidden backoff;
    // REST 200 responses must NOT reset SSE's forbidden backoff.
    await vi.advanceTimersByTimeAsync(20_000)
    expect(h.api.syncTeamNotifications.mock.calls.length).toBeGreaterThanOrEqual(5)
    expect(streamNotifications).toHaveBeenCalledTimes(1)
    expect(h.onAuthBlocked).toHaveBeenCalledTimes(2)

    // After SSE's 30s forbidden backoff elapses, SSE retries once more without re-triggering onAuthBlocked.
    await vi.advanceTimersByTimeAsync(11_000)
    expect(streamNotifications).toHaveBeenCalledTimes(2)
    expect(h.onAuthBlocked).toHaveBeenCalledTimes(2)

    h.service.dispose()
  })

  it('defers ETag commit until all sub-fetches succeed, emits partial-success notices once, and preserves dirty state on 304 expiry failures', async () => {
    const h = makeHarness(tempRoot)
    const entry = createSkillDir(
      tempRoot,
      'sample-skill',
      makeReceipt('skl_1', 'sample-skill', '1.0.0')
    )
    h.setLocalSkills([entry])

    const conditionalSync = vi.fn()
    Object.assign(h.api, { syncTeamNotificationsConditional: conditionalSync })

    // Initial baseline at E1 (rev 1 / skills 1).
    conditionalSync.mockResolvedValueOnce({
      notModified: false as const,
      etag: '"E1"',
      sync: {
        enabled: true,
        server_time: '2026-12-16T08:00:00Z',
        announcement_revision: '1',
        skills_revision: '1',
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
    h.teamSkill.mockResolvedValueOnce({
      items: [
        {
          id: 'skl_1',
          skill_name: 'sample-skill',
          display_name: 'Sample Skill',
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
        }
      ]
    })

    h.setView(makeAuthenticatedView())
    await vi.advanceTimersByTimeAsync(10)
    await vi.waitFor(() => {
      expect(h.service.getSnapshot().status).toBe('ready')
      expect(h.service.getSnapshot().syncing).toBe(false)
    })

    // Cycle 2: server advances to E2 (ann rev 2 + skills rev 2).
    // Announcements succeed with a new important notice, while skill lookup fails with 503.
    conditionalSync.mockResolvedValueOnce({
      notModified: false as const,
      etag: '"E2"',
      sync: {
        enabled: true,
        server_time: '2026-12-16T08:00:10Z',
        announcement_revision: '2',
        skills_revision: '2',
        skills_enabled: true
      }
    })
    h.api.listTeamAnnouncements.mockResolvedValueOnce({
      announcement_revision: '2',
      server_time: '2026-12-16T08:00:10Z',
      unread_count: 1,
      next_expiry_at: '2026-12-16T08:05:00Z',
      next_cursor: null,
      items: [
        {
          id: 'ann_partial_ok',
          title: 'Urgent Partial Notice',
          priority: 'important',
          publisher: 'Team Admin',
          published_at: '2026-12-16T08:00:09Z',
          expires_at: '2026-12-16T08:05:00Z',
          read_at: null
        }
      ]
    })
    h.teamSkill.mockRejectedValueOnce(new TeamApiError('server-error', 'lookup down', 503))

    await vi.advanceTimersByTimeAsync(10_000)
    // Important announcement notice MUST be emitted immediately despite skill lookup failure!
    await vi.waitFor(() => {
      expect(h.service.getSnapshot().syncError).toBe(true)
      expect(h.service.getSnapshot().syncing).toBe(false)
    })
    const afterPartial = h.service.getSnapshot()
    expect(afterPartial.notice?.importantAnnouncementCount).toBe(1)
    expect(afterPartial.notice?.firstAnnouncementTitle).toBe('Urgent Partial Notice')
    const noticeIdAfterPartial = afterPartial.notice?.id

    // Cycle 3 (30s backoff): E2 must NOT have been committed, so If-None-Match is omitted.
    conditionalSync.mockResolvedValueOnce({
      notModified: false as const,
      etag: '"E2"',
      sync: {
        enabled: true,
        server_time: '2026-12-16T08:00:40Z',
        announcement_revision: '2',
        skills_revision: '2',
        skills_enabled: true
      }
    })
    h.teamSkill.mockResolvedValueOnce({
      items: [
        {
          id: 'skl_1',
          skill_name: 'sample-skill',
          display_name: 'Sample Skill',
          version: '1.1.0',
          changelog: 'Bug fixes',
          updated_at: '2026-12-16T08:00:40Z',
          owner_id: 'usr_owner',
          can_update: false,
          content_sha256: 'd'.repeat(64),
          descriptor_sha256: 'e'.repeat(64),
          sha256: 'f'.repeat(64),
          code: 'ABCDEFGH',
          size_bytes: 120
        }
      ]
    })

    await vi.advanceTimersByTimeAsync(30_000)
    await vi.waitFor(() => {
      expect(h.service.getSnapshot().syncError).toBe(false)
      expect(h.service.getSnapshot().syncing).toBe(false)
    })
    expect(conditionalSync.mock.calls[2]?.[2]?.ifNoneMatch).toBeUndefined()
    const afterRecovery = h.service.getSnapshot()
    expect(afterRecovery.skillChanges).toHaveLength(1)
    expect(afterRecovery.unseenSkillChangeKeys).toHaveLength(1)
    // Skill updates remain badge/list only and do NOT emit a new popup notice or duplicate the announcement notice.
    expect(afterRecovery.notice?.id).toBe(noticeIdAfterPartial)

    // Now test 304 + expiryCrossed + follow-up announcement fetch failure -> ETag invalidated and next retry recovers.
    conditionalSync.mockResolvedValueOnce({ notModified: true as const, etag: '"E2"' })
    h.api.listTeamAnnouncements.mockRejectedValueOnce(
      new TeamApiError('server-error', 'temp 503', 503)
    )
    // Jump clock past expiry without firing expiry timer first, then let next poll return 304.
    h.advanceClockMs(5 * 60_000)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(h.service.getSnapshot().syncError).toBe(true)

    conditionalSync.mockResolvedValueOnce({
      notModified: false as const,
      etag: '"E2"',
      sync: {
        enabled: true,
        server_time: '2026-12-16T08:06:30Z',
        announcement_revision: '2',
        skills_revision: '2',
        skills_enabled: true
      }
    })
    h.api.listTeamAnnouncements.mockResolvedValueOnce({
      announcement_revision: '2',
      server_time: '2026-12-16T08:06:30Z',
      unread_count: 0,
      next_expiry_at: null,
      next_cursor: null,
      items: []
    })
    await vi.advanceTimersByTimeAsync(30_000)
    expect(conditionalSync.mock.calls[4]?.[2]?.ifNoneMatch).toBeUndefined()
    expect(h.service.getSnapshot().syncError).toBe(false)
    expect(h.service.getSnapshot().announcements).toEqual([])

    h.service.dispose()
  })

  it('enforces 429 Retry-After across SSE wakeups, online, foreground, refresh, and preserves SSE cooldown across suspend/resume', async () => {
    const h = makeHarness(tempRoot)

    let activeHandlers: { onReady: () => void; onSync: () => void } | undefined
    const conditionalSync = vi.fn()
    const streamNotifications = vi.fn(
      (
        _serverUrl: string,
        _token: string,
        handlers: { onReady: () => void; onSync: () => void },
        signal: AbortSignal
      ) =>
        new Promise<void>((_resolve, reject) => {
          activeHandlers = handlers
          signal.addEventListener('abort', () => reject(new TeamApiError('cancelled', 'aborted')), {
            once: true
          })
        })
    )
    Object.assign(h.api, {
      syncTeamNotificationsConditional: conditionalSync,
      streamTeamNotifications: streamNotifications
    })

    conditionalSync.mockResolvedValueOnce({
      notModified: false as const,
      etag: '"E1"',
      sync: {
        enabled: true,
        server_time: '2026-12-16T08:00:00Z',
        announcement_revision: '1',
        skills_revision: '0',
        skills_enabled: false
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

    // First SSE ready triggers 304 reconciliation which returns 429 Retry-After: 60s (+1s jitter).
    conditionalSync.mockRejectedValueOnce(
      new TeamApiError('rate-limited', 'too many requests', 429, 'RATE_LIMITED', undefined, 60_000)
    )
    activeHandlers?.onReady()
    await vi.advanceTimersByTimeAsync(100)
    expect(conditionalSync).toHaveBeenCalledTimes(2)
    expect(h.service.getSnapshot().syncError).toBe(true)

    // During the 60s window, SSE onSync, online, foreground focus, and manual refresh must NOT bypass 429.
    activeHandlers?.onSync()
    h.service.notifyOnline()
    h.setActivity({ foreground: false, suspended: false })
    h.setActivity({ foreground: true, suspended: false })
    await h.service.refresh()
    await vi.advanceTimersByTimeAsync(30_000)
    expect(conditionalSync).toHaveBeenCalledTimes(2)

    // After the 61s window expires, sync runs once and recovers.
    conditionalSync.mockResolvedValueOnce({
      notModified: false as const,
      etag: '"E2"',
      sync: {
        enabled: true,
        server_time: '2026-12-16T08:01:05Z',
        announcement_revision: '2',
        skills_revision: '0',
        skills_enabled: false
      }
    })
    h.api.listTeamAnnouncements.mockResolvedValueOnce({
      announcement_revision: '2',
      server_time: '2026-12-16T08:01:05Z',
      unread_count: 0,
      next_expiry_at: null,
      next_cursor: null,
      items: []
    })
    await vi.advanceTimersByTimeAsync(35_000)
    expect(conditionalSync).toHaveBeenCalledTimes(3)
    expect(h.service.getSnapshot().syncError).toBe(false)

    // Now test SSE 429 surviving system suspend/resume.
    streamNotifications.mockRejectedValueOnce(
      new TeamApiError('rate-limited', 'stream 429', 429, 'RATE_LIMITED', undefined, 45_000)
    )
    h.setActivity({ foreground: false, suspended: true })
    h.setActivity({ foreground: true, suspended: false })
    conditionalSync.mockResolvedValue({ notModified: true as const, etag: '"E2"' })
    await vi.advanceTimersByTimeAsync(200)
    const callsAfterFirst429 = streamNotifications.mock.calls.length

    // Suspend and resume 100ms later: SSE must still wait out the remaining ~46s Retry-After!
    h.setActivity({ foreground: false, suspended: true })
    await vi.advanceTimersByTimeAsync(100)
    h.setActivity({ foreground: true, suspended: false })
    await vi.advanceTimersByTimeAsync(20_000)
    expect(streamNotifications).toHaveBeenCalledTimes(callsAfterFirst429)

    await vi.advanceTimersByTimeAsync(30_000)
    expect(streamNotifications).toHaveBeenCalledTimes(callsAfterFirst429 + 1)

    h.service.dispose()
  })

  it('handles 503 NOTIFICATIONS_DISABLED on /sync and blocks late in-flight responses from resurrecting stale announcements', async () => {
    const h = makeHarness(tempRoot)

    let resolveInFlightSync: ((value: TeamSyncResponse) => void) | undefined
    h.api.syncTeamNotifications
      .mockResolvedValueOnce({
        enabled: true,
        server_time: '2026-12-16T08:00:00Z',
        announcement_revision: '1',
        skills_revision: '0',
        skills_enabled: false
      })
      .mockImplementationOnce(
        () =>
          new Promise<TeamSyncResponse>((resolve) => {
            resolveInFlightSync = resolve
          })
      )

    h.api.listTeamAnnouncements.mockResolvedValueOnce({
      announcement_revision: '1',
      server_time: '2026-12-16T08:00:00Z',
      unread_count: 1,
      next_expiry_at: null,
      next_cursor: null,
      items: [
        {
          id: 'ann_old',
          title: 'Old Notice',
          priority: 'normal',
          publisher: 'Team Admin',
          published_at: '2026-12-16T07:59:00Z',
          expires_at: null,
          read_at: null
        }
      ]
    })

    h.setView(makeAuthenticatedView())
    await vi.advanceTimersByTimeAsync(10)
    expect(h.service.getSnapshot().hasBadgeDot).toBe(true)

    // Start second sync (stays in flight), meanwhile getAnnouncementDetail receives 503 NOTIFICATIONS_DISABLED.
    await vi.advanceTimersByTimeAsync(10_000)
    h.api.getTeamAnnouncement.mockRejectedValueOnce(
      new TeamApiError('server-error', 'disabled', 503, 'NOTIFICATIONS_DISABLED')
    )
    const detail = await h.service.getAnnouncementDetail(
      'ann_old',
      h.service.getSnapshot().connectionKey
    )
    expect(detail.ok).toBe(false)
    expect(h.service.getSnapshot().status).toBe('disabled')
    expect(h.service.getSnapshot().hasBadgeDot).toBe(false)
    expect(h.service.getSnapshot().announcements).toEqual([])

    // Now the stale in-flight sync resolves with enabled: true — epoch guard MUST reject it!
    resolveInFlightSync?.({
      enabled: true,
      server_time: '2026-12-16T08:00:11Z',
      announcement_revision: '2',
      skills_revision: '0',
      skills_enabled: false
    })
    await vi.advanceTimersByTimeAsync(100)
    expect(h.service.getSnapshot().status).toBe('disabled')
    expect(h.service.getSnapshot().hasBadgeDot).toBe(false)
    expect(h.service.getSnapshot().announcements).toEqual([])

    // Direct ready -> 503 NOTIFICATIONS_DISABLED from /api/me/sync transitions cleanly to disabled.
    h.api.syncTeamNotifications
      .mockResolvedValueOnce({
        enabled: true,
        server_time: '2026-12-16T08:30:10Z',
        announcement_revision: '2',
        skills_revision: '0',
        skills_enabled: false
      })
      .mockRejectedValueOnce(
        new TeamApiError('server-error', 'disabled', 503, 'NOTIFICATIONS_DISABLED')
      )
      .mockRejectedValueOnce(
        new TeamApiError('server-error', 'still disabled', 503, 'NOTIFICATIONS_DISABLED')
      )
    h.api.listTeamAnnouncements.mockResolvedValueOnce({
      announcement_revision: '2',
      server_time: '2026-12-16T08:30:10Z',
      unread_count: 1,
      next_expiry_at: null,
      next_cursor: null,
      items: [
        {
          id: 'ann_active_before_disable',
          title: 'Active Before Disable',
          priority: 'normal',
          publisher: 'Team Admin',
          published_at: '2026-12-16T08:29:00Z',
          expires_at: null,
          read_at: null
        }
      ]
    })

    await h.service.refresh()
    expect(h.service.getSnapshot().status).toBe('ready')
    expect(h.service.getSnapshot().announcements.map((a) => a.id)).toEqual([
      'ann_active_before_disable'
    ])
    const syncCallsBeforeDirectDisable = h.api.syncTeamNotifications.mock.calls.length

    await vi.advanceTimersByTimeAsync(10_000)
    expect(h.api.syncTeamNotifications).toHaveBeenCalledTimes(syncCallsBeforeDirectDisable + 1)
    expect(h.service.getSnapshot().status).toBe('disabled')
    expect(h.service.getSnapshot().announcements).toEqual([])
    expect(h.service.getSnapshot().hasBadgeDot).toBe(false)
    expect(h.service.getSnapshot().syncError).toBe(false)

    // Probe stays quiet for 20m and fires at the 30m disabled probe interval.
    await vi.advanceTimersByTimeAsync(20 * 60_000)
    expect(h.api.syncTeamNotifications).toHaveBeenCalledTimes(syncCallsBeforeDirectDisable + 1)
    await vi.advanceTimersByTimeAsync(10 * 60_000 + 1_000)
    expect(h.api.syncTeamNotifications).toHaveBeenCalledTimes(syncCallsBeforeDirectDisable + 2)
    expect(h.service.getSnapshot().status).toBe('disabled')

    h.service.dispose()
  })

  it('keeps ETag working after manual refresh with skills disabled, awaits forced rerun during in-flight sync, handles 409 recovery 429, and isolates cross-session skill checks', async () => {
    const h = makeHarness(tempRoot)
    const conditionalSync = vi.fn()
    Object.assign(h.api, { syncTeamNotificationsConditional: conditionalSync })

    // 1. skills_enabled=false + manual refresh() must clear skillDirty so subsequent sync sends ETag.
    conditionalSync
      .mockResolvedValueOnce({
        notModified: false as const,
        etag: '"D1"',
        sync: {
          enabled: true,
          server_time: '2026-12-16T08:00:00Z',
          announcement_revision: '1',
          skills_revision: '0',
          skills_enabled: false
        }
      })
      .mockResolvedValueOnce({
        notModified: false as const,
        etag: '"D1"',
        sync: {
          enabled: true,
          server_time: '2026-12-16T08:00:05Z',
          announcement_revision: '1',
          skills_revision: '0',
          skills_enabled: false
        }
      })
      .mockResolvedValueOnce({
        notModified: true as const,
        etag: '"D1"'
      })

    h.api.listTeamAnnouncements
      .mockResolvedValueOnce({
        announcement_revision: '1',
        server_time: '2026-12-16T08:00:00Z',
        unread_count: 0,
        next_expiry_at: null,
        next_cursor: 'cur_2',
        items: []
      })
      .mockResolvedValueOnce({
        announcement_revision: '1',
        server_time: '2026-12-16T08:00:05Z',
        unread_count: 0,
        next_expiry_at: null,
        next_cursor: 'cur_2',
        items: []
      })

    h.setView(makeAuthenticatedView())
    await vi.advanceTimersByTimeAsync(10)
    await h.service.refresh()
    await vi.advanceTimersByTimeAsync(10_000)
    expect(conditionalSync.mock.calls[2]?.[2]?.ifNoneMatch).toBe('"D1"')

    // 2. Manual refresh() called while an older announcement fetch is in flight must await the new
    //    refresh cycle and NOT allow the older fetch to clear the newer dirty flag.
    let resolveOldList: ((value: TeamAnnouncementListResponse) => void) | undefined
    conditionalSync
      .mockResolvedValueOnce({
        notModified: false as const,
        etag: '"D2"',
        sync: {
          enabled: true,
          server_time: '2026-12-16T08:00:20Z',
          announcement_revision: '2',
          skills_revision: '0',
          skills_enabled: false
        }
      })
      .mockResolvedValueOnce({
        notModified: false as const,
        etag: '"D3"',
        sync: {
          enabled: true,
          server_time: '2026-12-16T08:00:21Z',
          announcement_revision: '3',
          skills_revision: '0',
          skills_enabled: false
        }
      })
    h.api.listTeamAnnouncements
      .mockImplementationOnce(
        () =>
          new Promise<TeamAnnouncementListResponse>((resolve) => {
            resolveOldList = resolve
          })
      )
      .mockResolvedValueOnce({
        announcement_revision: '3',
        server_time: '2026-12-16T08:00:21Z',
        unread_count: 1,
        next_expiry_at: null,
        next_cursor: 'cur_3',
        items: [
          {
            id: 'ann_fresh_refresh',
            title: 'Fresh After Refresh',
            priority: 'normal',
            publisher: 'Team Admin',
            published_at: '2026-12-16T08:00:21Z',
            expires_at: null,
            read_at: null
          }
        ]
      })

    await vi.advanceTimersByTimeAsync(10_000)
    const refreshPromise = h.service.refresh()
    resolveOldList?.({
      announcement_revision: '2',
      server_time: '2026-12-16T08:00:20Z',
      unread_count: 0,
      next_expiry_at: null,
      next_cursor: null,
      items: []
    })
    const refreshedSnap = await refreshPromise
    expect(refreshedSnap.announcements.map((a) => a.id)).toEqual(['ann_fresh_refresh'])

    // 3. 409 pagination recovery returning 429 sets syncError=true, records Retry-After, and recovers after deadline.
    h.api.listTeamAnnouncements
      .mockRejectedValueOnce(
        new TeamApiError('server-error', 'list changed', 409, 'ANNOUNCEMENT_LIST_CHANGED')
      )
      .mockRejectedValueOnce(
        new TeamApiError('rate-limited', 'slow down', 429, 'RATE_LIMITED', undefined, 50_000)
      )
      .mockResolvedValueOnce({
        announcement_revision: '4',
        server_time: '2026-12-16T08:01:20Z',
        unread_count: 0,
        next_expiry_at: null,
        next_cursor: null,
        items: []
      })
    conditionalSync.mockResolvedValueOnce({
      notModified: false as const,
      etag: '"D4"',
      sync: {
        enabled: true,
        server_time: '2026-12-16T08:01:20Z',
        announcement_revision: '4',
        skills_revision: '0',
        skills_enabled: false
      }
    })
    await h.service.loadMoreAnnouncements()
    expect(h.service.getSnapshot().syncError).toBe(true)
    const callsAfter409RateLimit = conditionalSync.mock.calls.length
    // Must stay quiet throughout the entire 51s Retry-After window (50s + 1s deterministic jitter).
    await vi.advanceTimersByTimeAsync(50_500)
    expect(conditionalSync).toHaveBeenCalledTimes(callsAfter409RateLimit)

    // Right after the 51s Retry-After deadline elapses, sync runs once and clears syncError.
    await vi.advanceTimersByTimeAsync(1_000)
    expect(conditionalSync).toHaveBeenCalledTimes(callsAfter409RateLimit + 1)
    expect(h.service.getSnapshot().syncError).toBe(false)

    h.service.dispose()
  })

  it('prevents a stale cross-session recheckLocalSkillsOnly finally block from clearing the new session mutex', async () => {
    let resolveSession1LocalRead: ((entries: OrgLocalSkillEntry[]) => void) | undefined
    let resolveSession2LocalRead: ((entries: OrgLocalSkillEntry[]) => void) | undefined
    let localReadCalls = 0

    let view: TeamView = { state: 'signedOut' }
    let generation = 1
    let activeStreamHandlers: { onReady: () => void; onSync: () => void } | undefined
    const conditionalSync = vi.fn().mockResolvedValue({
      notModified: false as const,
      etag: '"S1"',
      sync: {
        enabled: true,
        server_time: '2026-12-16T08:00:00Z',
        announcement_revision: '1',
        skills_revision: '1',
        skills_enabled: true
      }
    })
    const listTeamAnnouncements = vi.fn().mockResolvedValue({
      announcement_revision: '1',
      server_time: '2026-12-16T08:00:00Z',
      unread_count: 0,
      next_expiry_at: null,
      next_cursor: null,
      items: []
    })
    const streamTeamNotifications = vi.fn(
      (
        _serverUrl: string,
        _token: string,
        handlers: { onReady: () => void; onSync: () => void },
        signal: AbortSignal
      ) =>
        new Promise<void>((_resolve, reject) => {
          activeStreamHandlers = handlers
          signal.addEventListener('abort', () => reject(new TeamApiError('cancelled', 'aborted')), {
            once: true
          })
        })
    )
    const api = {
      syncTeamNotifications: vi.fn(),
      syncTeamNotificationsConditional: conditionalSync,
      streamTeamNotifications,
      listTeamAnnouncements,
      getTeamAnnouncement: vi.fn(),
      markTeamAnnouncementRead: vi.fn()
    }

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
        teamSkill: vi.fn().mockResolvedValue({ items: [] })
      },
      skills: {
        organizationLocalSkills: () => {
          localReadCalls += 1
          if (localReadCalls === 2) {
            return new Promise<OrgLocalSkillEntry[]>((resolve) => {
              resolveSession1LocalRead = resolve
            })
          }
          if (localReadCalls === 4) {
            return new Promise<OrgLocalSkillEntry[]>((resolve) => {
              resolveSession2LocalRead = resolve
            })
          }
          return Promise.resolve([])
        }
      },
      getDesktopActivity: () => ({ foreground: true, suspended: false }),
      subscribeDesktopActivity: () => () => undefined,
      onChanged: () => undefined,
      now: () => Date.now(),
      random: () => 0.5
    })

    // Session 1 initializes (localReadCalls = 1), then starts a slow local recheck (localReadCalls = 2).
    view = makeAuthenticatedView({ accountId: 'usr_1' })
    service.handleTeamViewChanged()
    await vi.advanceTimersByTimeAsync(10)
    service.handleLocalSkillsChanged()
    expect(localReadCalls).toBe(2)

    // Switch to Session 2 (localReadCalls = 3), then start Session 2's slow local recheck (localReadCalls = 4).
    view = makeAuthenticatedView({ accountId: 'usr_2' })
    generation = 2
    service.handleTeamViewChanged()
    await vi.advanceTimersByTimeAsync(10)
    const syncCallsBeforeSession2Recheck = conditionalSync.mock.calls.length
    service.handleLocalSkillsChanged()
    expect(localReadCalls).toBe(4)

    // Now Session 1's stale local read resolves while Session 2's recheck is still in flight!
    resolveSession1LocalRead?.([])
    await vi.advanceTimersByTimeAsync(10)

    // An SSE wakeup arriving while Session 2's local recheck is still in flight MUST defer (not run concurrently).
    activeStreamHandlers?.onSync()
    await vi.advanceTimersByTimeAsync(200)
    expect(conditionalSync).toHaveBeenCalledTimes(syncCallsBeforeSession2Recheck)

    // Once Session 2's local recheck finishes, the deferred rerun executes cleanly.
    resolveSession2LocalRead?.([])
    await vi.advanceTimersByTimeAsync(100)
    expect(conditionalSync).toHaveBeenCalledTimes(syncCallsBeforeSession2Recheck + 1)

    service.dispose()
  })

  it('prevents tight loops on account-blocking 403 across /sync, /announcements, /skills/lookup, and /stream when account check stays authenticated', async () => {
    const endpoints: ReadonlyArray<'sync' | 'announcements' | 'skills' | 'stream'> = [
      'sync',
      'announcements',
      'skills',
      'stream'
    ]

    for (const failingEndpoint of endpoints) {
      const h = makeHarness(tempRoot)
      const authView = makeAuthenticatedView()
      h.onAuthBlocked.mockImplementation(() => {
        h.setView({ ...authView })
      })

      const entry = createSkillDir(
        tempRoot,
        `sample-skill-block-${failingEndpoint}`,
        makeReceipt(
          `skl_block_${failingEndpoint}`,
          `sample-skill-block-${failingEndpoint}`,
          '1.0.0'
        )
      )
      h.setLocalSkills([entry])

      let syncAttempts = 0
      let announcementAttempts = 0
      let skillAttempts = 0
      let streamAttempts = 0

      h.api.syncTeamNotifications.mockImplementation(async () => {
        syncAttempts += 1
        if (failingEndpoint === 'sync' && syncAttempts <= 2) {
          throw new TeamApiError('seat-required', 'seat required', 403, 'SEAT_REQUIRED')
        }
        return {
          enabled: true,
          server_time: '2026-12-16T08:00:00Z',
          announcement_revision: '1',
          skills_revision: '1',
          skills_enabled: failingEndpoint === 'skills'
        }
      })
      h.api.listTeamAnnouncements.mockImplementation(async () => {
        announcementAttempts += 1
        if (failingEndpoint === 'announcements' && announcementAttempts <= 2) {
          throw new TeamApiError('seat-required', 'seat required', 403, 'SEAT_REQUIRED')
        }
        return {
          announcement_revision: '1',
          server_time: '2026-12-16T08:00:00Z',
          unread_count: 0,
          next_expiry_at: null,
          next_cursor: null,
          items: []
        }
      })
      h.teamSkill.mockImplementation(async () => {
        skillAttempts += 1
        if (failingEndpoint === 'skills' && skillAttempts <= 2) {
          throw new TeamApiError('seat-required', 'seat required', 403, 'SEAT_REQUIRED')
        }
        return { items: [] }
      })
      const streamTeamNotifications = vi.fn(
        (
          _serverUrl: string,
          _token: string,
          handlers: { onReady: () => void; onSync: () => void },
          signal: AbortSignal
        ) => {
          streamAttempts += 1
          if (failingEndpoint === 'stream' && streamAttempts <= 2) {
            return Promise.reject(
              new TeamApiError('seat-required', 'seat required', 403, 'SEAT_REQUIRED')
            )
          }
          handlers.onReady()
          return new Promise<void>((_resolve, reject) => {
            signal.addEventListener(
              'abort',
              () => reject(new TeamApiError('cancelled', 'aborted')),
              {
                once: true
              }
            )
          })
        }
      )
      if (failingEndpoint === 'stream') {
        Object.assign(h.api, { streamTeamNotifications })
      }

      h.setView(authView)
      await vi.advanceTimersByTimeAsync(1_000)

      // First account-blocking 403 triggers exactly 1 account check and backs off 30s (no 0ms loop).
      await vi.waitFor(() => {
        expect(h.onAuthBlocked).toHaveBeenCalledTimes(1)
        expect(h.service.getSnapshot().status).toBe('idle')
        expect(h.service.getSnapshot().syncing).toBe(false)
      })
      expect(syncAttempts).toBe(1)

      await vi.advanceTimersByTimeAsync(25_000)
      expect(syncAttempts).toBe(1)

      // At 30s, second failure backs off to 60s WITHOUT re-triggering onAuthBlocked.
      await vi.advanceTimersByTimeAsync(5_000)
      await vi.waitFor(() => {
        expect(syncAttempts).toBe(2)
        expect(h.service.getSnapshot().status).toBe('idle')
        expect(h.service.getSnapshot().syncing).toBe(false)
      })
      expect(h.onAuthBlocked).toHaveBeenCalledTimes(1)

      await vi.advanceTimersByTimeAsync(50_000)
      expect(syncAttempts).toBe(2)

      // At 60s, third attempt succeeds and recovers cleanly to ready.
      await vi.advanceTimersByTimeAsync(11_000)
      await vi.waitFor(() => {
        expect(syncAttempts, `endpoint=${failingEndpoint}`).toBeGreaterThanOrEqual(3)
        expect(h.service.getSnapshot().status, `endpoint=${failingEndpoint}`).toBe('ready')
        expect(h.service.getSnapshot().syncing, `endpoint=${failingEndpoint}`).toBe(false)
      })
      expect(h.onAuthBlocked).toHaveBeenCalledTimes(1)

      h.service.dispose()
    }
  })

  it('isolates generic 403 on skill lookup so same-cycle announcement notices still emit and announcements remain usable', async () => {
    const h = makeHarness(tempRoot)
    const authView = makeAuthenticatedView()
    h.onAuthBlocked.mockImplementation(() => {
      h.setView({ ...authView })
    })

    const entry = createSkillDir(
      tempRoot,
      'sample-skill-403',
      makeReceipt('skl_403', 'sample-skill-403', '1.0.0')
    )
    h.setLocalSkills([entry])

    const conditionalSync = vi.fn()
    Object.assign(h.api, { syncTeamNotificationsConditional: conditionalSync })

    // Initial baseline at E1.
    conditionalSync.mockResolvedValueOnce({
      notModified: false as const,
      etag: '"E1"',
      sync: {
        enabled: true,
        server_time: '2026-12-16T08:00:00Z',
        announcement_revision: '1',
        skills_revision: '1',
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
    h.teamSkill.mockResolvedValueOnce({
      items: [
        {
          id: 'skl_403',
          skill_name: 'sample-skill-403',
          display_name: 'Sample Skill 403',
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
        }
      ]
    })

    h.setView(authView)
    await vi.advanceTimersByTimeAsync(10)
    await vi.waitFor(() => {
      expect(h.service.getSnapshot().status).toBe('ready')
      expect(h.service.getSnapshot().syncing).toBe(false)
    })

    // Cycle 2: announcements advance to rev 2 with a new important notice; skill lookup returns generic 403.
    conditionalSync.mockResolvedValueOnce({
      notModified: false as const,
      etag: '"E2"',
      sync: {
        enabled: true,
        server_time: '2026-12-16T08:00:10Z',
        announcement_revision: '2',
        skills_revision: '2',
        skills_enabled: true
      }
    })
    h.api.listTeamAnnouncements.mockResolvedValueOnce({
      announcement_revision: '2',
      server_time: '2026-12-16T08:00:10Z',
      unread_count: 1,
      next_expiry_at: null,
      next_cursor: null,
      items: [
        {
          id: 'ann_survives_skill_403',
          title: 'Important Survives Skill 403',
          priority: 'important',
          publisher: 'Team Admin',
          published_at: '2026-12-16T08:00:09Z',
          expires_at: null,
          read_at: null
        }
      ]
    })
    h.teamSkill.mockRejectedValueOnce(
      new TeamApiError('server-error', 'skill forbidden', 403, 'FORBIDDEN')
    )

    await vi.advanceTimersByTimeAsync(10_000)
    await vi.waitFor(() => {
      expect(h.service.getSnapshot().syncing).toBe(false)
    })

    // Same-cycle announcement notice MUST fire immediately and announcements MUST stay intact.
    const afterSkill403 = h.service.getSnapshot()
    expect(afterSkill403.status).toBe('ready')
    expect(afterSkill403.announcements.map((a) => a.id)).toEqual(['ann_survives_skill_403'])
    expect(afterSkill403.notice?.importantAnnouncementCount).toBe(1)
    expect(afterSkill403.notice?.firstAnnouncementTitle).toBe('Important Survives Skill 403')
    const noticeId = afterSkill403.notice?.id
    expect(h.onAuthBlocked).toHaveBeenCalledTimes(1)

    // Announcements remain interactive while skills are in 30s forbidden cooldown.
    h.api.getTeamAnnouncement.mockResolvedValueOnce({
      id: 'ann_survives_skill_403',
      title: 'Important Survives Skill 403',
      body: 'Details',
      priority: 'important',
      publisher: 'Team Admin',
      published_at: '2026-12-16T08:00:09Z',
      expires_at: null,
      read_at: null
    })
    const detail = await h.service.getAnnouncementDetail(
      'ann_survives_skill_403',
      h.service.getSnapshot().connectionKey
    )
    expect(detail.ok).toBe(true)

    // During the 30s skill-forbidden window, announcement polling continues at normal 10s cadence
    // WITHOUT hitting /skills/lookup again and WITHOUT committing E2.
    conditionalSync.mockResolvedValue({
      notModified: false as const,
      etag: '"E2"',
      sync: {
        enabled: true,
        server_time: '2026-12-16T08:00:40Z',
        announcement_revision: '2',
        skills_revision: '2',
        skills_enabled: true
      }
    })
    const skillCallsBeforeCooldown = h.teamSkill.mock.calls.length
    await vi.advanceTimersByTimeAsync(20_000)
    expect(h.teamSkill).toHaveBeenCalledTimes(skillCallsBeforeCooldown)
    expect(conditionalSync.mock.calls.length).toBeGreaterThanOrEqual(4)
    expect(conditionalSync.mock.calls[2]?.[2]?.ifNoneMatch).toBeUndefined()

    // After 30s skill-forbidden backoff elapses, skill lookup retries, recovers, and does NOT duplicate the toast.
    h.teamSkill.mockResolvedValueOnce({
      items: [
        {
          id: 'skl_403',
          skill_name: 'sample-skill-403',
          display_name: 'Sample Skill 403',
          version: '1.1.0',
          changelog: 'Recovered',
          updated_at: '2026-12-16T08:00:40Z',
          owner_id: 'usr_owner',
          can_update: false,
          content_sha256: 'd'.repeat(64),
          descriptor_sha256: 'e'.repeat(64),
          sha256: 'f'.repeat(64),
          code: 'ABCDEFGH',
          size_bytes: 120
        }
      ]
    })

    await vi.advanceTimersByTimeAsync(11_000)
    await vi.waitFor(() => {
      expect(h.service.getSnapshot().skillChanges).toHaveLength(1)
      expect(h.service.getSnapshot().syncing).toBe(false)
    })
    expect(h.service.getSnapshot().syncError).toBe(false)
    expect(h.service.getSnapshot().unseenSkillChangeKeys).toHaveLength(1)
    // Skill recovery does not emit a new popup notice or duplicate the previous important announcement notice.
    expect(h.service.getSnapshot().notice?.id).toBe(noticeId)

    h.service.dispose()
  })

  it('enforces 429 Retry-After immediately across concurrent sync sub-fetches, direct methods, and async local skill reads', async () => {
    // Part A: 409 recovery 429 blocks concurrent /sync's follow-up announcement fetch, and direct
    // loadMore/detail/markRead respect the active 429 deadline without firing requests.
    const h = makeHarness(tempRoot)
    const entry = createSkillDir(
      tempRoot,
      'sample-skill-429',
      makeReceipt('skl_429', 'sample-skill-429', '1.0.0')
    )
    h.setLocalSkills([entry])

    let resolveSync2: ((v: TeamSyncResponse) => void) | undefined
    let rejectRecovery429: ((err: unknown) => void) | undefined

    h.api.syncTeamNotifications
      .mockResolvedValueOnce({
        enabled: true,
        server_time: '2026-12-16T08:00:00Z',
        announcement_revision: '1',
        skills_revision: '1',
        skills_enabled: true
      })
      .mockImplementationOnce(
        () =>
          new Promise<TeamSyncResponse>((resolve) => {
            resolveSync2 = resolve
          })
      )
    h.api.listTeamAnnouncements
      .mockResolvedValueOnce({
        announcement_revision: '1',
        server_time: '2026-12-16T08:00:00Z',
        unread_count: 1,
        next_expiry_at: null,
        next_cursor: 'cur_2',
        items: [
          {
            id: 'ann_1',
            title: 'Notice 1',
            priority: 'normal',
            publisher: 'Team Admin',
            published_at: '2026-12-16T07:59:00Z',
            expires_at: null,
            read_at: null
          }
        ]
      })
      .mockRejectedValueOnce(
        new TeamApiError('server-error', 'changed', 409, 'ANNOUNCEMENT_LIST_CHANGED')
      )
      .mockImplementationOnce(
        () =>
          new Promise<TeamAnnouncementListResponse>((_resolve, reject) => {
            rejectRecovery429 = reject
          })
      )
    h.teamSkill.mockResolvedValueOnce({ items: [] })

    h.setView(makeAuthenticatedView())
    await vi.advanceTimersByTimeAsync(10)
    await vi.waitFor(() => {
      expect(h.service.getSnapshot().status).toBe('ready')
      expect(h.service.getSnapshot().syncing).toBe(false)
    })

    // Start loadMore -> 409 -> recovery list call hangs in flight.
    const loadMorePromise = h.service.loadMoreAnnouncements()
    await vi.advanceTimersByTimeAsync(10_000)
    // Periodic /sync #2 is now in flight concurrently with 409 recovery.
    expect(h.api.syncTeamNotifications).toHaveBeenCalledTimes(2)
    expect(h.api.listTeamAnnouncements).toHaveBeenCalledTimes(3)

    // 409 recovery fails with 429 (60s), then /sync #2 resolves with rev 2.
    rejectRecovery429?.(
      new TeamApiError('rate-limited', 'too many', 429, 'RATE_LIMITED', undefined, 60_000)
    )
    await loadMorePromise
    resolveSync2?.({
      enabled: true,
      server_time: '2026-12-16T08:00:10Z',
      announcement_revision: '2',
      skills_revision: '2',
      skills_enabled: true
    })
    await vi.advanceTimersByTimeAsync(50)

    // Neither follow-up /announcements nor /skills/lookup may fire while the 60s 429 is active!
    expect(h.api.listTeamAnnouncements).toHaveBeenCalledTimes(3)
    expect(h.teamSkill).toHaveBeenCalledTimes(1)

    // Direct detail/markRead/loadMore calls during 429 cooldown must also short-circuit without HTTP calls.
    const detailBlocked = await h.service.getAnnouncementDetail(
      'ann_1',
      h.service.getSnapshot().connectionKey
    )
    expect(detailBlocked).toEqual({ ok: false, code: 'unavailable' })
    expect(h.api.getTeamAnnouncement).not.toHaveBeenCalled()

    const markBlocked = await h.service.markAnnouncementRead(
      'ann_1',
      h.service.getSnapshot().connectionKey
    )
    expect(markBlocked).toEqual({ ok: false, code: 'unavailable' })
    expect(h.api.markTeamAnnouncementRead).not.toHaveBeenCalled()

    h.service.dispose()

    // Part B: 429 recorded while organizationLocalSkills() disk read is awaiting must block teamSkill lookup.
    let resolveDiskRead: ((entries: OrgLocalSkillEntry[]) => void) | undefined
    let diskReadCalls = 0
    const skillLookup = vi.fn().mockResolvedValue({ items: [] })
    const getTeamAnnouncement = vi
      .fn()
      .mockRejectedValueOnce(
        new TeamApiError('rate-limited', 'detail 429', 429, 'RATE_LIMITED', undefined, 45_000)
      )
    const apiB = {
      syncTeamNotifications: vi.fn().mockResolvedValue({
        enabled: true,
        server_time: '2026-12-16T08:00:00Z',
        announcement_revision: '1',
        skills_revision: '1',
        skills_enabled: true
      }),
      listTeamAnnouncements: vi.fn().mockResolvedValue({
        announcement_revision: '1',
        server_time: '2026-12-16T08:00:00Z',
        unread_count: 0,
        next_expiry_at: null,
        next_cursor: null,
        items: []
      }),
      getTeamAnnouncement,
      markTeamAnnouncementRead: vi.fn()
    }
    const authViewB = makeAuthenticatedView()
    const serviceB = new TeamNotificationSyncService({
      team: {
        getView: () => authViewB,
        getConnectionGeneration: () => 1,
        teamNotifications: (execute) =>
          execute(
            apiB as unknown as Parameters<typeof execute>[0],
            authViewB.serverUrl ?? 'https://team.example.com',
            'tok_1'
          ),
        teamSkill: skillLookup
      },
      skills: {
        organizationLocalSkills: () => {
          diskReadCalls += 1
          if (diskReadCalls === 2) {
            return new Promise<OrgLocalSkillEntry[]>((resolve) => {
              resolveDiskRead = resolve
            })
          }
          return Promise.resolve([entry])
        }
      },
      getDesktopActivity: () => ({ foreground: true, suspended: false }),
      subscribeDesktopActivity: () => () => undefined,
      onChanged: () => undefined,
      now: () => Date.now(),
      random: () => 0.5
    })

    await vi.advanceTimersByTimeAsync(10)
    await vi.waitFor(() => {
      expect(skillLookup).toHaveBeenCalledTimes(1)
    })

    // Trigger local skill recheck (disk read #2 hangs), then getAnnouncementDetail hits 429 (45s).
    serviceB.handleLocalSkillsChanged()
    expect(diskReadCalls).toBe(2)
    await serviceB.getAnnouncementDetail('ann_x', serviceB.getSnapshot().connectionKey)
    expect(getTeamAnnouncement).toHaveBeenCalledTimes(1)

    // Repeating getAnnouncementDetail at 0ms must NOT fire a second request.
    await serviceB.getAnnouncementDetail('ann_x', serviceB.getSnapshot().connectionKey)
    expect(getTeamAnnouncement).toHaveBeenCalledTimes(1)

    // Now disk read #2 finishes — post-read 429 gate must block teamSkill lookup!
    resolveDiskRead?.([entry])
    await vi.advanceTimersByTimeAsync(100)
    expect(skillLookup).toHaveBeenCalledTimes(1)

    serviceB.dispose()
  })

  it('anchors refresh() completion to cycle start, reruns after concurrent markAnnouncementRead skip, and guards stale refresh waiters by epoch', async () => {
    // Part A: old /sync returning skills_enabled=false while refresh() is called mid-flight must
    // NOT satisfy refresh() prematurely; refresh() awaits the fresh /sync with skills_enabled=true.
    const h = makeHarness(tempRoot)
    const entry = createSkillDir(
      tempRoot,
      'sample-skill-ref',
      makeReceipt('skl_ref', 'sample-skill-ref', '1.0.0')
    )
    h.setLocalSkills([entry])

    let resolveOldSync: ((v: TeamSyncResponse) => void) | undefined
    h.api.syncTeamNotifications
      .mockResolvedValueOnce({
        enabled: true,
        server_time: '2026-12-16T08:00:00Z',
        announcement_revision: '1',
        skills_revision: '0',
        skills_enabled: false
      })
      .mockImplementationOnce(
        () =>
          new Promise<TeamSyncResponse>((resolve) => {
            resolveOldSync = resolve
          })
      )
      .mockResolvedValueOnce({
        enabled: true,
        server_time: '2026-12-16T08:00:12Z',
        announcement_revision: '2',
        skills_revision: '1',
        skills_enabled: true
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
            id: 'ann_1',
            title: 'Old Notice',
            priority: 'normal',
            publisher: 'Team Admin',
            published_at: '2026-12-16T07:59:00Z',
            expires_at: null,
            read_at: null
          }
        ]
      })
      .mockResolvedValueOnce({
        announcement_revision: '1',
        server_time: '2026-12-16T08:00:10Z',
        unread_count: 1,
        next_expiry_at: null,
        next_cursor: null,
        items: [
          {
            id: 'ann_1',
            title: 'Old Notice',
            priority: 'normal',
            publisher: 'Team Admin',
            published_at: '2026-12-16T07:59:00Z',
            expires_at: null,
            read_at: null
          }
        ]
      })
      .mockResolvedValueOnce({
        announcement_revision: '2',
        server_time: '2026-12-16T08:00:12Z',
        unread_count: 1,
        next_expiry_at: null,
        next_cursor: null,
        items: [
          {
            id: 'ann_2',
            title: 'Fresh Notice',
            priority: 'normal',
            publisher: 'Team Admin',
            published_at: '2026-12-16T08:00:11Z',
            expires_at: null,
            read_at: null
          }
        ]
      })
    h.teamSkill.mockResolvedValue({
      items: [
        {
          id: 'skl_ref',
          skill_name: 'sample-skill-ref',
          display_name: 'Sample Skill Ref',
          version: '2.0.0',
          changelog: 'Updated',
          updated_at: '2026-12-16T08:00:12Z',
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
    await vi.advanceTimersByTimeAsync(10)
    await vi.advanceTimersByTimeAsync(10_000)
    // Old /sync #2 is now in flight; trigger manual refresh().
    const refresh1 = h.service.refresh()
    resolveOldSync?.({
      enabled: true,
      server_time: '2026-12-16T08:00:10Z',
      announcement_revision: '1',
      skills_revision: '0',
      skills_enabled: false
    })
    const snap1 = await refresh1
    expect(snap1.skillsEnabled).toBe(true)
    expect(snap1.announcementRevision).toBe('2')
    expect(snap1.skillChanges).toHaveLength(1)

    // Part B: markAnnouncementRead() completes mid-flight during refresh() -> skipped fetch reruns
    // cleanly before refresh() resolves.
    let resolveSkippedPage: ((v: TeamAnnouncementListResponse) => void) | undefined
    h.api.syncTeamNotifications
      .mockResolvedValueOnce({
        enabled: true,
        server_time: '2026-12-16T08:00:20Z',
        announcement_revision: '3',
        skills_revision: '1',
        skills_enabled: true
      })
      .mockResolvedValueOnce({
        enabled: true,
        server_time: '2026-12-16T08:00:21Z',
        announcement_revision: '3',
        skills_revision: '1',
        skills_enabled: true
      })
    h.api.listTeamAnnouncements
      .mockImplementationOnce(
        () =>
          new Promise<TeamAnnouncementListResponse>((resolve) => {
            resolveSkippedPage = resolve
          })
      )
      .mockResolvedValueOnce({
        announcement_revision: '3',
        server_time: '2026-12-16T08:00:21Z',
        unread_count: 0,
        next_expiry_at: null,
        next_cursor: null,
        items: [
          {
            id: 'ann_2',
            title: 'Fresh Notice',
            priority: 'normal',
            publisher: 'Team Admin',
            published_at: '2026-12-16T08:00:11Z',
            expires_at: null,
            read_at: '2026-12-16T08:00:20Z'
          }
        ]
      })
    h.api.markTeamAnnouncementRead.mockResolvedValueOnce({
      id: 'ann_2',
      read_at: '2026-12-16T08:00:20Z'
    })

    const refresh2 = h.service.refresh()
    await vi.waitFor(() => {
      expect(resolveSkippedPage).toBeDefined()
    })
    await h.service.markAnnouncementRead('ann_2', h.service.getSnapshot().connectionKey)
    resolveSkippedPage?.({
      announcement_revision: '2',
      server_time: '2026-12-16T08:00:20Z',
      unread_count: 1,
      next_expiry_at: null,
      next_cursor: null,
      items: []
    })
    const snap2 = await refresh2
    expect(snap2.announcementRevision).toBe('3')
    expect(snap2.unreadAnnouncementCount).toBe(0)

    h.service.dispose()

    // Part C: stale refresh() waiter from an older epoch MUST NOT clear the new epoch's 30s backoff.
    let resolveHangingLocalRead: ((entries: OrgLocalSkillEntry[]) => void) | undefined
    let readCount = 0
    let currentView: TeamView = makeAuthenticatedView()
    const syncEpoch = vi
      .fn()
      .mockResolvedValueOnce({
        enabled: true,
        server_time: '2026-12-16T08:00:00Z',
        announcement_revision: '1',
        skills_revision: '1',
        skills_enabled: true
      })
      .mockRejectedValueOnce(new TeamApiError('server-error', 'temp 503', 503))
    const apiC = {
      syncTeamNotifications: syncEpoch,
      listTeamAnnouncements: vi.fn().mockResolvedValue({
        announcement_revision: '1',
        server_time: '2026-12-16T08:00:00Z',
        unread_count: 0,
        next_expiry_at: null,
        next_cursor: null,
        items: []
      }),
      getTeamAnnouncement: vi.fn(),
      markTeamAnnouncementRead: vi.fn()
    }
    const serviceC = new TeamNotificationSyncService({
      team: {
        getView: () => currentView,
        getConnectionGeneration: () => 1,
        teamNotifications: (execute) =>
          execute(
            apiC as unknown as Parameters<typeof execute>[0],
            'https://team.example.com',
            'tok_1'
          ),
        teamSkill: vi.fn().mockResolvedValue({ items: [] })
      },
      skills: {
        organizationLocalSkills: () => {
          readCount += 1
          if (readCount === 2) {
            return new Promise<OrgLocalSkillEntry[]>((resolve) => {
              resolveHangingLocalRead = resolve
            })
          }
          return Promise.resolve([])
        }
      },
      getDesktopActivity: () => ({ foreground: true, suspended: false }),
      subscribeDesktopActivity: () => () => undefined,
      onChanged: () => undefined,
      now: () => Date.now(),
      random: () => 0.5
    })

    await vi.advanceTimersByTimeAsync(10)
    // Start hanging local skill recheck and a refresh() waiting on it in epoch 1.
    serviceC.handleLocalSkillsChanged()
    const staleRefresh = serviceC.refresh()

    // Flap unreachable -> authenticated (same account & generation) -> new epoch hits 503 (30s backoff).
    currentView = { state: 'unreachable', serverUrl: 'https://team.example.com' }
    serviceC.handleTeamViewChanged()
    currentView = makeAuthenticatedView()
    serviceC.handleTeamViewChanged()
    await vi.advanceTimersByTimeAsync(10)
    expect(syncEpoch).toHaveBeenCalledTimes(2)
    expect(serviceC.getSnapshot().syncError).toBe(true)

    // Old local skill read resolves -> stale refresh() must exit without clobbering new epoch's 30s backoff.
    resolveHangingLocalRead?.([])
    await staleRefresh
    await vi.advanceTimersByTimeAsync(15_000)
    expect(syncEpoch).toHaveBeenCalledTimes(2)

    serviceC.dispose()
  })

  it('prevents a stale aborted SSE catch from polluting a newer SSE connection cooldown', async () => {
    const h = makeHarness(tempRoot)
    let rejectOldStream: ((err: unknown) => void) | undefined
    let streamCalls = 0
    const streamTeamNotifications = vi.fn(() => {
      streamCalls += 1
      if (streamCalls === 1) {
        // Simulate token refresh ignoring abort and rejecting later with 429.
        return new Promise<void>((_resolve, reject) => {
          rejectOldStream = reject
        })
      }
      if (streamCalls === 2) {
        return Promise.reject(new TeamApiError('server-error', 'transient 503', 503))
      }
      return new Promise<void>(() => undefined)
    })
    Object.assign(h.api, { streamTeamNotifications })

    h.api.syncTeamNotifications.mockResolvedValue({
      enabled: true,
      server_time: '2026-12-16T08:00:00Z',
      announcement_revision: '1',
      skills_revision: '0',
      skills_enabled: false
    })
    h.api.listTeamAnnouncements.mockResolvedValue({
      announcement_revision: '1',
      server_time: '2026-12-16T08:00:00Z',
      unread_count: 0,
      next_expiry_at: null,
      next_cursor: null,
      items: []
    })

    h.setView(makeAuthenticatedView())
    await vi.advanceTimersByTimeAsync(10)
    expect(streamCalls).toBe(1)

    // Disable via getAnnouncementDetail (stops stream #1), then recover to ready via refresh() (starts stream #2).
    h.api.getTeamAnnouncement.mockRejectedValueOnce(
      new TeamApiError('server-error', 'disabled', 503, 'NOTIFICATIONS_DISABLED')
    )
    await h.service.getAnnouncementDetail('ann_1', h.service.getSnapshot().connectionKey)
    expect(h.service.getSnapshot().status).toBe('disabled')

    // Old stream #1 rejects with 429 (60s) right as stream #2 starts after recovery.
    await h.service.refresh()
    expect(streamCalls).toBe(2)
    rejectOldStream?.(
      new TeamApiError('rate-limited', 'stale 429', 429, 'RATE_LIMITED', undefined, 60_000)
    )
    await vi.advanceTimersByTimeAsync(10)

    // Stream #2 failed with plain 503 -> must reconnect after ~2s (NOT 61s from stale stream #1).
    await vi.advanceTimersByTimeAsync(2_500)
    expect(streamCalls).toBe(3)

    h.service.dispose()
  })

  it('does not commit candidate ETag when applied announcement revision mismatches /sync revision', async () => {
    const h = makeHarness(tempRoot)
    const conditionalSync = vi.fn()
    Object.assign(h.api, { syncTeamNotificationsConditional: conditionalSync })

    // Cycle 1: /sync returns E2 (rev 2), /announcements returns stale rev 1 -> must NOT commit E2.
    conditionalSync
      .mockResolvedValueOnce({
        notModified: false as const,
        etag: '"E2"',
        sync: {
          enabled: true,
          server_time: '2026-12-16T08:00:00Z',
          announcement_revision: '2',
          skills_revision: '0',
          skills_enabled: false
        }
      })
      // Cycle 2: /sync returns E2 (rev 2), /announcements returns ahead rev 3 -> must NOT commit E2.
      .mockResolvedValueOnce({
        notModified: false as const,
        etag: '"E2"',
        sync: {
          enabled: true,
          server_time: '2026-12-16T08:00:10Z',
          announcement_revision: '2',
          skills_revision: '0',
          skills_enabled: false
        }
      })
      // Cycle 3: /sync returns E3 (rev 3), /announcements returns matching rev 3 -> commits E3!
      .mockResolvedValueOnce({
        notModified: false as const,
        etag: '"E3"',
        sync: {
          enabled: true,
          server_time: '2026-12-16T08:00:20Z',
          announcement_revision: '3',
          skills_revision: '0',
          skills_enabled: false
        }
      })
      // Cycle 4: sends If-None-Match: "E3".
      .mockResolvedValueOnce({
        notModified: true as const,
        etag: '"E3"'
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
        announcement_revision: '3',
        server_time: '2026-12-16T08:00:10Z',
        unread_count: 0,
        next_expiry_at: null,
        next_cursor: null,
        items: []
      })
      .mockResolvedValueOnce({
        announcement_revision: '3',
        server_time: '2026-12-16T08:00:20Z',
        unread_count: 0,
        next_expiry_at: null,
        next_cursor: null,
        items: []
      })

    h.setView(makeAuthenticatedView())
    await vi.advanceTimersByTimeAsync(10)
    expect(conditionalSync).toHaveBeenCalledTimes(1)

    await vi.advanceTimersByTimeAsync(10_000)
    expect(conditionalSync).toHaveBeenCalledTimes(2)
    expect(conditionalSync.mock.calls[1]?.[2]?.ifNoneMatch).toBeUndefined()

    await vi.advanceTimersByTimeAsync(10_000)
    expect(conditionalSync).toHaveBeenCalledTimes(3)
    expect(conditionalSync.mock.calls[2]?.[2]?.ifNoneMatch).toBeUndefined()

    await vi.advanceTimersByTimeAsync(10_000)
    expect(conditionalSync).toHaveBeenCalledTimes(4)
    expect(conditionalSync.mock.calls[3]?.[2]?.ifNoneMatch).toBe('"E3"')

    h.service.dispose()
  })

  it('invalidates ETag and refuses to regress announcements when a 304 expiry refetch returns an older revision', async () => {
    const h = makeHarness(tempRoot)
    const conditionalSync = vi.fn()
    Object.assign(h.api, { syncTeamNotificationsConditional: conditionalSync })

    // Cycle 1: commit E2 at announcement revision 2 with an expiring announcement.
    conditionalSync
      .mockResolvedValueOnce({
        notModified: false as const,
        etag: '"E2"',
        sync: {
          enabled: true,
          server_time: '2026-12-16T08:00:00Z',
          announcement_revision: '2',
          skills_revision: '0',
          skills_enabled: false
        }
      })
      // Cycle 2: 304 while expiry has crossed; refetch returns stale revision 1.
      .mockResolvedValueOnce({ notModified: true as const, etag: '"E2"' })
      // Cycle 3: E2 must have been cleared (no If-None-Match); server returns clean rev 2.
      .mockResolvedValueOnce({
        notModified: false as const,
        etag: '"E2"',
        sync: {
          enabled: true,
          server_time: '2026-12-16T08:00:20Z',
          announcement_revision: '2',
          skills_revision: '0',
          skills_enabled: false
        }
      })
      // Cycle 4: E2 is re-committed once rev 2 reconciles cleanly.
      .mockResolvedValueOnce({ notModified: true as const, etag: '"E2"' })

    h.api.listTeamAnnouncements
      .mockResolvedValueOnce({
        announcement_revision: '2',
        server_time: '2026-12-16T08:00:00Z',
        unread_count: 1,
        next_expiry_at: '2026-12-16T08:05:00Z',
        next_cursor: null,
        items: [
          {
            id: 'ann_rev2',
            title: 'Current Revision 2 Notice',
            priority: 'normal',
            publisher: 'Team Admin',
            published_at: '2026-12-16T07:59:00Z',
            expires_at: '2026-12-16T08:05:00Z',
            read_at: null
          }
        ]
      })
      .mockResolvedValueOnce({
        announcement_revision: '1',
        server_time: '2026-12-16T08:05:10Z',
        unread_count: 1,
        next_expiry_at: null,
        next_cursor: null,
        items: [
          {
            id: 'ann_stale_rev1',
            title: 'Stale Revision 1 Notice',
            priority: 'normal',
            publisher: 'Team Admin',
            published_at: '2026-12-16T07:00:00Z',
            expires_at: null,
            read_at: null
          }
        ]
      })
      .mockResolvedValueOnce({
        announcement_revision: '2',
        server_time: '2026-12-16T08:05:20Z',
        unread_count: 0,
        next_expiry_at: null,
        next_cursor: null,
        items: []
      })

    h.setView(makeAuthenticatedView())
    await vi.advanceTimersByTimeAsync(10)
    expect(h.service.getSnapshot().announcementRevision).toBe('2')

    // Jump clock past expiry without firing the expiry timer first so poll #2 returns 304 + expiryCrossed.
    h.advanceClockMs(5 * 60_000)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(conditionalSync).toHaveBeenCalledTimes(2)
    expect(conditionalSync.mock.calls[1]?.[2]?.ifNoneMatch).toBe('"E2"')
    // Must NOT regress to stale rev 1!
    expect(h.service.getSnapshot().announcementRevision).toBe('2')
    expect(h.service.getSnapshot().announcements.map((a) => a.id)).toEqual(['ann_rev2'])

    // Poll #3 must omit If-None-Match (E2 invalidated) and reconcile cleanly.
    await vi.advanceTimersByTimeAsync(10_000)
    expect(conditionalSync).toHaveBeenCalledTimes(3)
    expect(conditionalSync.mock.calls[2]?.[2]?.ifNoneMatch).toBeUndefined()
    expect(h.service.getSnapshot().announcements).toEqual([])

    // Poll #4 resumes sending If-None-Match: "E2".
    await vi.advanceTimersByTimeAsync(10_000)
    expect(conditionalSync).toHaveBeenCalledTimes(4)
    expect(conditionalSync.mock.calls[3]?.[2]?.ifNoneMatch).toBe('"E2"')

    h.service.dispose()
  })

  it('blocks multi-batch skill lookup chunk #2 and post-401 auth-retry callbacks when a concurrent 429 is recorded', async () => {
    // Part A: 101 local skills -> batch 1 in flight -> concurrent 409 recovery returns 429 (60s)
    // -> batch 2 MUST NOT fire during the 61s cooldown.
    const h = makeHarness(tempRoot)
    const entries: OrgLocalSkillEntry[] = []
    for (let i = 0; i < 101; i += 1) {
      entries.push(
        createSkillDir(
          tempRoot,
          `batch-skill-${i}`,
          makeReceipt(`skl_batch_${i}`, `batch-skill-${i}`, '1.0.0')
        )
      )
    }
    h.setLocalSkills(entries)

    let resolveBatch1: ((value: { items: unknown[] }) => void) | undefined
    h.api.syncTeamNotifications.mockResolvedValue({
      enabled: true,
      server_time: '2026-12-16T08:00:00Z',
      announcement_revision: '1',
      skills_revision: '1',
      skills_enabled: true
    })
    h.api.listTeamAnnouncements
      .mockResolvedValueOnce({
        announcement_revision: '1',
        server_time: '2026-12-16T08:00:00Z',
        unread_count: 0,
        next_expiry_at: null,
        next_cursor: 'cur_2',
        items: []
      })
      .mockRejectedValueOnce(
        new TeamApiError('server-error', 'changed', 409, 'ANNOUNCEMENT_LIST_CHANGED')
      )
      .mockRejectedValueOnce(
        new TeamApiError('rate-limited', 'too many', 429, 'RATE_LIMITED', undefined, 60_000)
      )
    h.teamSkill.mockImplementationOnce(
      () =>
        new Promise<{ items: unknown[] }>((resolve) => {
          resolveBatch1 = resolve
        })
    )

    h.setView(makeAuthenticatedView())
    await vi.advanceTimersByTimeAsync(10)
    await vi.waitFor(() => {
      expect(resolveBatch1).toBeDefined()
    })
    expect(h.teamSkill).toHaveBeenCalledTimes(1)

    // Record 429 (60s) via concurrent getAnnouncementDetail while batch 1 is still in flight.
    h.api.getTeamAnnouncement.mockRejectedValueOnce(
      new TeamApiError('rate-limited', 'detail 429', 429, 'RATE_LIMITED', undefined, 60_000)
    )
    await h.service.getAnnouncementDetail('ann_any', h.service.getSnapshot().connectionKey)

    // Now batch 1 resolves -> batch 2 MUST be blocked by the active 61s 429 deadline!
    resolveBatch1?.({ items: [] })
    await vi.advanceTimersByTimeAsync(100)
    await vi.waitFor(() => {
      expect(h.service.getSnapshot().syncing).toBe(false)
    })
    expect(h.teamSkill).toHaveBeenCalledTimes(1)
    expect(h.service.getSnapshot().syncError).toBe(true)

    h.service.dispose()

    // Part B: Detail A gets 401 and awaits token refresh inside teamNotifications; Detail B hits 429
    // before refresh finishes -> auth-retry callback for Detail A MUST NOT fire a second HTTP call.
    let releaseTokenRefresh: (() => void) | undefined
    const getTeamAnnouncement = vi
      .fn<(serverUrl: string, token: string, id: string) => Promise<TeamAnnouncementDetail>>()
      .mockImplementation(async (_url, token, id) => {
        if (id === 'ann_a' && token === 'expired_tok') {
          throw new TeamApiError('unauthorized', 'expired', 401)
        }
        if (id === 'ann_b') {
          throw new TeamApiError(
            'rate-limited',
            'slow down',
            429,
            'RATE_LIMITED',
            undefined,
            60_000
          )
        }
        return {
          id,
          title: 'Should Not Retry During 429',
          body: 'Body',
          priority: 'normal',
          publisher: 'Team Admin',
          published_at: '2026-12-16T08:00:00Z',
          expires_at: null,
          read_at: null
        }
      })
    const apiB = {
      syncTeamNotifications: vi.fn().mockResolvedValue({
        enabled: true,
        server_time: '2026-12-16T08:00:00Z',
        announcement_revision: '1',
        skills_revision: '0',
        skills_enabled: false
      }),
      listTeamAnnouncements: vi.fn().mockResolvedValue({
        announcement_revision: '1',
        server_time: '2026-12-16T08:00:00Z',
        unread_count: 0,
        next_expiry_at: null,
        next_cursor: null,
        items: []
      }),
      getTeamAnnouncement,
      markTeamAnnouncementRead: vi.fn()
    }
    const authViewB = makeAuthenticatedView()
    const serviceB = new TeamNotificationSyncService({
      team: {
        getView: () => authViewB,
        getConnectionGeneration: () => 1,
        // Emulate TeamAccountOwner.withAuthorizedCaseRequest 401 refresh + retry flow.
        teamNotifications: async (execute) => {
          try {
            return await execute(
              apiB as unknown as Parameters<typeof execute>[0],
              'https://team.example.com',
              'expired_tok'
            )
          } catch (error) {
            if (error instanceof TeamApiError && error.code === 'unauthorized') {
              await new Promise<void>((resolve) => {
                releaseTokenRefresh = resolve
              })
              return execute(
                apiB as unknown as Parameters<typeof execute>[0],
                'https://team.example.com',
                'fresh_tok'
              )
            }
            throw error
          }
        },
        teamSkill: vi.fn()
      },
      skills: { organizationLocalSkills: async () => [] },
      getDesktopActivity: () => ({ foreground: true, suspended: false }),
      subscribeDesktopActivity: () => () => undefined,
      onChanged: () => undefined,
      now: () => Date.now(),
      random: () => 0.5
    })

    await vi.advanceTimersByTimeAsync(10)
    const detailAPromise = serviceB.getAnnouncementDetail(
      'ann_a',
      serviceB.getSnapshot().connectionKey
    )
    await vi.waitFor(() => {
      expect(releaseTokenRefresh).toBeDefined()
    })
    const detailBResult = await serviceB.getAnnouncementDetail(
      'ann_b',
      serviceB.getSnapshot().connectionKey
    )
    expect(detailBResult.ok).toBe(false)
    expect(getTeamAnnouncement).toHaveBeenCalledTimes(2)

    // Token refresh finishes now -> Detail A's retry callback MUST see active 429 and NOT call API!
    releaseTokenRefresh?.()
    const detailAResult = await detailAPromise
    expect(detailAResult).toEqual({ ok: false, code: 'unavailable' })
    expect(getTeamAnnouncement).toHaveBeenCalledTimes(2)

    serviceB.dispose()
  })

  it('preserves a longer 429 Retry-After deadline across a concurrent account-blocking 403 recheck on the same scopeKey', async () => {
    const h = makeHarness(tempRoot)
    const authView = makeAuthenticatedView()
    h.onAuthBlocked.mockImplementation(() => {
      h.setView({ ...authView })
    })

    let rejectSync2: ((err: unknown) => void) | undefined
    h.api.syncTeamNotifications
      .mockResolvedValueOnce({
        enabled: true,
        server_time: '2026-12-16T08:00:00Z',
        announcement_revision: '1',
        skills_revision: '0',
        skills_enabled: false
      })
      .mockImplementationOnce(
        () =>
          new Promise<TeamSyncResponse>((_resolve, reject) => {
            rejectSync2 = reject
          })
      )
      .mockResolvedValue({
        enabled: true,
        server_time: '2026-12-16T08:01:20Z',
        announcement_revision: '1',
        skills_revision: '0',
        skills_enabled: false
      })
    h.api.listTeamAnnouncements.mockResolvedValue({
      announcement_revision: '1',
      server_time: '2026-12-16T08:00:00Z',
      unread_count: 0,
      next_expiry_at: null,
      next_cursor: null,
      items: []
    })

    h.setView(authView)
    await vi.advanceTimersByTimeAsync(10)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(h.api.syncTeamNotifications).toHaveBeenCalledTimes(2)

    // Concurrent detail hits 429 Retry-After: 60s (deadline = +61s).
    h.api.getTeamAnnouncement.mockRejectedValueOnce(
      new TeamApiError('rate-limited', 'slow down', 429, 'RATE_LIMITED', undefined, 60_000)
    )
    await h.service.getAnnouncementDetail('ann_1', h.service.getSnapshot().connectionKey)

    // In-flight /sync #2 fails with 403 SEAT_REQUIRED (30s backoff) and account check re-publishes authenticated.
    rejectSync2?.(new TeamApiError('seat-required', 'seat required', 403, 'SEAT_REQUIRED'))
    await vi.advanceTimersByTimeAsync(10)
    expect(h.onAuthBlocked).toHaveBeenCalledTimes(1)

    // Must NOT fire at 30s (account-block backoff) or 60.5s — must honor the longer 61s 429 deadline!
    await vi.advanceTimersByTimeAsync(30_000)
    expect(h.api.syncTeamNotifications).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(30_500)
    expect(h.api.syncTeamNotifications).toHaveBeenCalledTimes(2)

    // Right after 61s elapses, sync #3 fires and recovers cleanly.
    await vi.advanceTimersByTimeAsync(1_000)
    expect(h.api.syncTeamNotifications).toHaveBeenCalledTimes(3)
    expect(h.service.getSnapshot().status).toBe('ready')

    h.service.dispose()
  })

  it('does not stitch alternating skipped cycles to satisfy refresh() and surfaces syncError when refresh attempts are exhausted', async () => {
    // Part A: Cycle 1 announcements succeed (rev 2), skills skipped -> Cycle 2 announcements skipped
    // (markAnnouncementRead), skills succeed -> refresh() must run Cycle 3 and return rev 3!
    const h = makeHarness(tempRoot)
    const entry = createSkillDir(
      tempRoot,
      'sample-skill-alt',
      makeReceipt('skl_alt', 'sample-skill-alt', '1.0.0')
    )
    h.setLocalSkills([entry])

    let listCall = 0
    let skillCall = 0
    let syncCall = 0
    h.api.syncTeamNotifications.mockImplementation(async () => {
      syncCall += 1
      if (syncCall === 1) {
        return {
          enabled: true,
          server_time: '2026-12-16T08:00:00Z',
          announcement_revision: '1',
          skills_revision: '1',
          skills_enabled: true
        }
      }
      if (syncCall === 2) {
        return {
          enabled: true,
          server_time: '2026-12-16T08:00:05Z',
          announcement_revision: '2',
          skills_revision: '2',
          skills_enabled: true
        }
      }
      return {
        enabled: true,
        server_time: '2026-12-16T08:00:06Z',
        announcement_revision: '3',
        skills_revision: '2',
        skills_enabled: true
      }
    })
    h.api.markTeamAnnouncementRead.mockResolvedValue({
      id: 'ann_1',
      read_at: '2026-12-16T08:00:06Z'
    })
    h.api.listTeamAnnouncements.mockImplementation(async () => {
      listCall += 1
      if (listCall === 1) {
        return {
          announcement_revision: '1',
          server_time: '2026-12-16T08:00:00Z',
          unread_count: 1,
          next_expiry_at: null,
          next_cursor: null,
          items: [
            {
              id: 'ann_1',
              title: 'Notice 1',
              priority: 'normal',
              publisher: 'Team Admin',
              published_at: '2026-12-16T07:59:00Z',
              expires_at: null,
              read_at: null
            }
          ]
        }
      }
      if (listCall === 2) {
        return {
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
              published_at: '2026-12-16T07:59:00Z',
              expires_at: null,
              read_at: null
            }
          ]
        }
      }
      if (listCall === 3) {
        // Trigger concurrent markAnnouncementRead during Cycle 2 announcement fetch -> skips rev 3.
        await h.service.markAnnouncementRead('ann_1', h.service.getSnapshot().connectionKey)
        return {
          announcement_revision: '3',
          server_time: '2026-12-16T08:00:06Z',
          unread_count: 1,
          next_expiry_at: null,
          next_cursor: null,
          items: []
        }
      }
      return {
        announcement_revision: '3',
        server_time: '2026-12-16T08:00:06Z',
        unread_count: 0,
        next_expiry_at: null,
        next_cursor: null,
        items: [
          {
            id: 'ann_1',
            title: 'Notice 1',
            priority: 'normal',
            publisher: 'Team Admin',
            published_at: '2026-12-16T07:59:00Z',
            expires_at: null,
            read_at: '2026-12-16T08:00:06Z'
          }
        ]
      }
    })
    h.teamSkill.mockImplementation(async () => {
      skillCall += 1
      if (skillCall === 2) {
        // Cycle 1 of refresh(): bump local catalog so skills skip while announcements succeeded.
        h.service.handleLocalSkillsChanged()
      }
      return { items: [] }
    })

    h.setView(makeAuthenticatedView())
    await vi.advanceTimersByTimeAsync(10)
    await vi.waitFor(() => {
      expect(h.service.getSnapshot().status).toBe('ready')
      expect(h.service.getSnapshot().syncing).toBe(false)
    })

    const refreshed = await h.service.refresh()
    expect(refreshed.announcementRevision).toBe('3')
    expect(refreshed.unreadAnnouncementCount).toBe(0)
    expect(refreshed.syncError).toBe(false)

    // Part B: 5 consecutive read conflicts exhaust bounded refresh attempts and surface syncError=true.
    h.api.listTeamAnnouncements.mockImplementation(async () => {
      await h.service.markAnnouncementRead('ann_1', h.service.getSnapshot().connectionKey)
      return {
        announcement_revision: '4',
        server_time: '2026-12-16T08:00:10Z',
        unread_count: 0,
        next_expiry_at: null,
        next_cursor: null,
        items: []
      }
    })
    const exhausted = await h.service.refresh()
    expect(exhausted.syncError).toBe(true)

    h.service.dispose()
  })

  it('keeps SSE connected and announcements timely from initial login even when skill lookup continuously returns generic 403', async () => {
    const h = makeHarness(tempRoot)
    const entry = createSkillDir(
      tempRoot,
      'sample-skill-persistent-403',
      makeReceipt('skl_p403', 'sample-skill-persistent-403', '1.0.0')
    )
    h.setLocalSkills([entry])

    let activeStreamHandlers: { onReady: () => void; onSync: () => void } | undefined
    const streamTeamNotifications = vi.fn(
      (
        _serverUrl: string,
        _token: string,
        handlers: { onReady: () => void; onSync: () => void },
        signal: AbortSignal
      ) => {
        activeStreamHandlers = handlers
        handlers.onReady()
        return new Promise<void>((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(new TeamApiError('cancelled', 'aborted')), {
            once: true
          })
        })
      }
    )
    Object.assign(h.api, { streamTeamNotifications })

    let announcementRev = '1'
    h.api.syncTeamNotifications.mockImplementation(async () => ({
      enabled: true,
      server_time: '2026-12-16T08:00:00Z',
      announcement_revision: announcementRev,
      skills_revision: '1',
      skills_enabled: true
    }))
    h.api.listTeamAnnouncements.mockImplementation(async () => ({
      announcement_revision: announcementRev,
      server_time: '2026-12-16T08:00:00Z',
      unread_count: announcementRev === '2' ? 1 : 0,
      next_expiry_at: null,
      next_cursor: null,
      items:
        announcementRev === '2'
          ? [
              {
                id: 'ann_realtime_during_skill_403',
                title: 'Urgent During Skill 403',
                priority: 'important',
                publisher: 'Team Admin',
                published_at: '2026-12-16T08:03:31Z',
                expires_at: '2026-12-16T08:04:31Z',
                read_at: null
              }
            ]
          : []
    }))
    h.teamSkill.mockRejectedValue(
      new TeamApiError('server-error', 'skill forbidden', 403, 'FORBIDDEN')
    )

    h.setView(makeAuthenticatedView())
    await vi.advanceTimersByTimeAsync(10)
    await vi.waitFor(() => {
      expect(h.service.getSnapshot().status).toBe('ready')
      expect(h.service.getSnapshot().syncing).toBe(false)
    })

    // SSE MUST connect immediately despite skill 403, and syncError stays false.
    expect(streamTeamNotifications).toHaveBeenCalledTimes(1)
    expect(h.service.getSnapshot().syncError).toBe(false)
    expect(h.teamSkill).toHaveBeenCalledTimes(1)

    // Advance through 30s, 60s, and 120s skill backoffs (t=30s, t=90s, t=210s) -> 4 total skill calls.
    await vi.advanceTimersByTimeAsync(30_000)
    await vi.waitFor(() => {
      expect(h.teamSkill).toHaveBeenCalledTimes(2)
      expect(h.service.getSnapshot().syncing).toBe(false)
    })
    await vi.advanceTimersByTimeAsync(60_000)
    await vi.waitFor(() => {
      expect(h.teamSkill).toHaveBeenCalledTimes(3)
      expect(h.service.getSnapshot().syncing).toBe(false)
    })
    await vi.advanceTimersByTimeAsync(120_000)
    await vi.waitFor(() => {
      expect(h.teamSkill).toHaveBeenCalledTimes(4)
      expect(h.service.getSnapshot().syncing).toBe(false)
    })

    // At t=211s (now inside the 300s skill cooldown), SSE pushes an urgent announcement (80ms sync).
    // 20ms later, a local skill catalog change fires — it MUST NOT cancel or defer the 80ms SSE sync!
    await vi.advanceTimersByTimeAsync(1_000)
    announcementRev = '2'
    activeStreamHandlers?.onSync()
    await vi.advanceTimersByTimeAsync(20)
    h.service.handleLocalSkillsChanged()

    await vi.advanceTimersByTimeAsync(80)
    await vi.waitFor(() => {
      expect(h.service.getSnapshot().announcementRevision).toBe('2')
    })
    expect(h.service.getSnapshot().notice?.importantAnnouncementCount).toBe(1)
    expect(h.service.getSnapshot().notice?.firstAnnouncementTitle).toBe('Urgent During Skill 403')
    // Skill lookup stayed gated in its 300s cooldown during the SSE announcement push.
    expect(h.teamSkill).toHaveBeenCalledTimes(4)

    h.service.dispose()
  })

  it('preserves SSE 429 Retry-After across unreachable flaps and same-scopeKey account rechecks', async () => {
    // Part A: SSE hits 429 (60s -> 61s with jitter) -> unreachable at 1s -> authenticated (same scopeKey) at 2s.
    // SSE must NOT reconnect at 2s; it must honor the remaining 61s deadline.
    const h = makeHarness(tempRoot)
    const authView = makeAuthenticatedView()
    h.onAuthBlocked.mockImplementation(() => {
      h.setView({ ...authView })
    })

    const streamTeamNotifications = vi
      .fn()
      .mockRejectedValueOnce(
        new TeamApiError('rate-limited', 'stream 429', 429, 'RATE_LIMITED', undefined, 60_000)
      )
      .mockImplementation(
        (
          _serverUrl: string,
          _token: string,
          handlers: { onReady: () => void; onSync: () => void },
          signal: AbortSignal
        ) => {
          handlers.onReady()
          return new Promise<void>((_resolve, reject) => {
            signal.addEventListener(
              'abort',
              () => reject(new TeamApiError('cancelled', 'aborted')),
              {
                once: true
              }
            )
          })
        }
      )
    Object.assign(h.api, { streamTeamNotifications })

    h.api.syncTeamNotifications.mockResolvedValue({
      enabled: true,
      server_time: '2026-12-16T08:00:00Z',
      announcement_revision: '1',
      skills_revision: '0',
      skills_enabled: false
    })
    h.api.listTeamAnnouncements.mockResolvedValue({
      announcement_revision: '1',
      server_time: '2026-12-16T08:00:00Z',
      unread_count: 0,
      next_expiry_at: null,
      next_cursor: null,
      items: []
    })

    h.setView(authView)
    await vi.advanceTimersByTimeAsync(10)
    expect(streamTeamNotifications).toHaveBeenCalledTimes(1)

    // Flap unreachable -> authenticated (same scopeKey) at t=1s..2s.
    await vi.advanceTimersByTimeAsync(1_000)
    h.setView({ state: 'unreachable', serverUrl: 'https://team.example.com' })
    await vi.advanceTimersByTimeAsync(1_000)
    h.setView({ ...authView })
    await vi.advanceTimersByTimeAsync(100)
    expect(streamTeamNotifications).toHaveBeenCalledTimes(1)

    // Trigger account-blocking 403 via detail at t=3s; account check stays authenticated -> REST recovers at ~33s.
    // SSE must STILL wait until the original ~61s deadline!
    h.api.getTeamAnnouncement.mockRejectedValueOnce(
      new TeamApiError('seat-required', 'seat required', 403, 'SEAT_REQUIRED')
    )
    await h.service.getAnnouncementDetail('ann_1', h.service.getSnapshot().connectionKey)
    await vi.advanceTimersByTimeAsync(35_000)
    expect(h.service.getSnapshot().status).toBe('ready')
    expect(streamTeamNotifications).toHaveBeenCalledTimes(1)

    // Still quiet at 60s total, then reconnects cleanly right after 61s total.
    await vi.advanceTimersByTimeAsync(22_000)
    expect(streamTeamNotifications).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(3_000)
    expect(streamTeamNotifications).toHaveBeenCalledTimes(2)

    h.service.dispose()
  })

  it('reruns inside refresh() when markAnnouncementRead dirties announcements after announcements succeeded but before skills finish', async () => {
    const h = makeHarness(tempRoot)
    const entry = createSkillDir(
      tempRoot,
      'sample-skill-mid-read',
      makeReceipt('skl_mid_read', 'sample-skill-mid-read', '1.0.0')
    )
    h.setLocalSkills([entry])

    let syncCall = 0
    h.api.syncTeamNotifications.mockImplementation(async () => {
      syncCall += 1
      return {
        enabled: true,
        server_time: '2026-12-16T08:00:00Z',
        announcement_revision: syncCall <= 1 ? '1' : syncCall === 2 ? '2' : '3',
        skills_revision: '1',
        skills_enabled: true
      }
    })
    let listCall = 0
    h.api.listTeamAnnouncements.mockImplementation(async () => {
      listCall += 1
      return {
        announcement_revision: listCall <= 1 ? '1' : listCall === 2 ? '2' : '3',
        server_time: '2026-12-16T08:00:00Z',
        unread_count: listCall <= 2 ? 1 : 0,
        next_expiry_at: null,
        next_cursor: null,
        items: [
          {
            id: 'ann_1',
            title: 'Notice 1',
            priority: 'normal',
            publisher: 'Team Admin',
            published_at: '2026-12-16T07:59:00Z',
            expires_at: null,
            read_at: listCall <= 2 ? null : '2026-12-16T08:00:05Z'
          }
        ]
      }
    })
    h.api.markTeamAnnouncementRead.mockResolvedValue({
      id: 'ann_1',
      read_at: '2026-12-16T08:00:05Z'
    })

    let skillCall = 0
    h.teamSkill.mockImplementation(async () => {
      skillCall += 1
      if (skillCall === 2) {
        // Cycle 1 of refresh(): announcements already succeeded (rev 2); now markAnnouncementRead
        // runs while skills are still in flight, re-dirtying announcements!
        await h.service.markAnnouncementRead('ann_1', h.service.getSnapshot().connectionKey)
      }
      return { items: [] }
    })

    h.setView(makeAuthenticatedView())
    await vi.advanceTimersByTimeAsync(10)
    await vi.waitFor(() => {
      expect(h.service.getSnapshot().status).toBe('ready')
      expect(h.service.getSnapshot().syncing).toBe(false)
    })

    const refreshed = await h.service.refresh()
    expect(refreshed.announcementRevision).toBe('3')
    expect(refreshed.unreadAnnouncementCount).toBe(0)
    expect(refreshed.syncError).toBe(false)

    h.service.dispose()
  })

  it('refuses to regress announcements on 409 pagination refetch returning an older revision and reconciles promptly even with SSE connected', async () => {
    const h = makeHarness(tempRoot)
    const conditionalSync = vi.fn()
    const streamTeamNotifications = vi.fn(
      (
        _serverUrl: string,
        _token: string,
        handlers: { onReady: () => void; onSync: () => void },
        signal: AbortSignal
      ) => {
        handlers.onReady()
        return new Promise<void>((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(new TeamApiError('cancelled', 'aborted')), {
            once: true
          })
        })
      }
    )
    Object.assign(h.api, {
      syncTeamNotificationsConditional: conditionalSync,
      streamTeamNotifications
    })

    conditionalSync
      .mockResolvedValueOnce({
        notModified: false as const,
        etag: '"P2"',
        sync: {
          enabled: true,
          server_time: '2026-12-16T08:00:00Z',
          announcement_revision: '2',
          skills_revision: '0',
          skills_enabled: false
        }
      })
      .mockResolvedValueOnce({ notModified: true as const, etag: '"P2"' })
      .mockResolvedValueOnce({
        notModified: false as const,
        etag: '"P3"',
        sync: {
          enabled: true,
          server_time: '2026-12-16T08:00:15Z',
          announcement_revision: '3',
          skills_revision: '0',
          skills_enabled: false
        }
      })

    h.api.listTeamAnnouncements
      .mockResolvedValueOnce({
        announcement_revision: '2',
        server_time: '2026-12-16T08:00:00Z',
        unread_count: 1,
        next_expiry_at: null,
        next_cursor: 'cur_page_2',
        items: [
          {
            id: 'ann_rev2',
            title: 'Current Rev 2',
            priority: 'normal',
            publisher: 'Team Admin',
            published_at: '2026-12-16T07:59:00Z',
            expires_at: null,
            read_at: null
          }
        ]
      })
      // loadMore -> 409 ANNOUNCEMENT_LIST_CHANGED
      .mockRejectedValueOnce(
        new TeamApiError('server-error', 'list changed', 409, 'ANNOUNCEMENT_LIST_CHANGED')
      )
      // 409 recovery refetch returns stale revision 1!
      .mockResolvedValueOnce({
        announcement_revision: '1',
        server_time: '2026-12-16T08:00:05Z',
        unread_count: 1,
        next_expiry_at: null,
        next_cursor: null,
        items: [
          {
            id: 'ann_stale_rev1',
            title: 'Stale Rev 1',
            priority: 'normal',
            publisher: 'Team Admin',
            published_at: '2026-12-16T07:00:00Z',
            expires_at: null,
            read_at: null
          }
        ]
      })
      // Prompt reconciliation poll fetches rev 3 cleanly.
      .mockResolvedValueOnce({
        announcement_revision: '3',
        server_time: '2026-12-16T08:00:15Z',
        unread_count: 1,
        next_expiry_at: null,
        next_cursor: null,
        items: [
          {
            id: 'ann_rev3',
            title: 'Fresh Rev 3',
            priority: 'normal',
            publisher: 'Team Admin',
            published_at: '2026-12-16T08:00:10Z',
            expires_at: null,
            read_at: null
          }
        ]
      })

    h.setView(makeAuthenticatedView())
    await vi.advanceTimersByTimeAsync(200)
    expect(h.service.getSnapshot().announcementRevision).toBe('2')
    expect(conditionalSync).toHaveBeenCalledTimes(2)

    // 409 recovery receives stale rev 1 -> must NOT regress announcements from rev 2 to rev 1!
    await h.service.loadMoreAnnouncements()
    expect(h.service.getSnapshot().announcementRevision).toBe('2')
    expect(h.service.getSnapshot().announcements.map((a) => a.id)).toEqual(['ann_rev2'])

    // Despite SSE being connected, announcementDirty forces a prompt 10s reconciliation poll (NOT 10m!)
    // and omits the invalidated ETag.
    await vi.advanceTimersByTimeAsync(10_500)
    expect(conditionalSync).toHaveBeenCalledTimes(3)
    expect(conditionalSync.mock.calls[2]?.[2]?.ifNoneMatch).toBeUndefined()
    expect(h.service.getSnapshot().announcementRevision).toBe('3')
    expect(h.service.getSnapshot().announcements.map((a) => a.id)).toEqual(['ann_rev3'])

    h.service.dispose()
  })

  it('preserves pending SSE wakeups when a concurrent local skill recheck hits 403 alongside another catalog mutation', async () => {
    const h = makeHarness(tempRoot)
    const entry = createSkillDir(
      tempRoot,
      'sample-skill-wake',
      makeReceipt('skl_wake', 'sample-skill-wake', '1.0.0')
    )
    h.setLocalSkills([entry])

    let activeStreamHandlers: { onReady: () => void; onSync: () => void } | undefined
    const streamTeamNotifications = vi.fn(
      (
        _serverUrl: string,
        _token: string,
        handlers: { onReady: () => void; onSync: () => void },
        signal: AbortSignal
      ) => {
        activeStreamHandlers = handlers
        handlers.onReady()
        return new Promise<void>((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(new TeamApiError('cancelled', 'aborted')), {
            once: true
          })
        })
      }
    )
    Object.assign(h.api, { streamTeamNotifications })

    let announcementRev = '1'
    h.api.syncTeamNotifications.mockImplementation(async () => ({
      enabled: true,
      server_time: '2026-12-16T08:00:00Z',
      announcement_revision: announcementRev,
      skills_revision: '1',
      skills_enabled: true
    }))
    h.api.listTeamAnnouncements.mockImplementation(async () => ({
      announcement_revision: announcementRev,
      server_time: '2026-12-16T08:00:00Z',
      unread_count: announcementRev === '2' ? 1 : 0,
      next_expiry_at: null,
      next_cursor: null,
      items:
        announcementRev === '2'
          ? [
              {
                id: 'ann_sse_during_recheck',
                title: 'Urgent During Skill Recheck',
                priority: 'important',
                publisher: 'Team Admin',
                published_at: '2026-12-16T08:00:01Z',
                expires_at: null,
                read_at: null
              }
            ]
          : []
    }))

    let rejectRecheckLookup: ((err: unknown) => void) | undefined
    h.teamSkill.mockResolvedValueOnce({ items: [] }).mockImplementationOnce(
      () =>
        new Promise<{ items: unknown[] }>((_resolve, reject) => {
          rejectRecheckLookup = reject
        })
    )

    h.setView(makeAuthenticatedView())
    await vi.advanceTimersByTimeAsync(200)
    await vi.waitFor(() => {
      expect(h.service.getSnapshot().status).toBe('ready')
      expect(h.service.getSnapshot().syncing).toBe(false)
    })

    // Start local skill recheck (hangs in lookup), then both SSE onSync (rerunPending=true) and
    // another handleLocalSkillsChanged (localSkillRecheckPending=true) arrive concurrently.
    h.service.handleLocalSkillsChanged()
    await vi.waitFor(() => {
      expect(rejectRecheckLookup).toBeDefined()
    })
    announcementRev = '2'
    activeStreamHandlers?.onSync()
    h.service.handleLocalSkillsChanged()

    // In-flight skill lookup fails with generic 403 -> finally MUST drain rerunPending immediately
    // instead of losing it inside the skill-cooldown recheck branch!
    rejectRecheckLookup?.(new TeamApiError('server-error', 'skill forbidden', 403, 'FORBIDDEN'))
    await vi.advanceTimersByTimeAsync(100)
    await vi.waitFor(() => {
      expect(h.service.getSnapshot().announcementRevision).toBe('2')
    })
    expect(h.service.getSnapshot().notice?.importantAnnouncementCount).toBe(1)
    expect(h.service.getSnapshot().notice?.firstAnnouncementTitle).toBe(
      'Urgent During Skill Recheck'
    )

    h.service.dispose()
  })

  it('does not postpone normal announcement polling when repeated local catalog changes occur during skill 403 cooldown', async () => {
    const h = makeHarness(tempRoot)
    const entry = createSkillDir(
      tempRoot,
      'sample-skill-poll-keep',
      makeReceipt('skl_poll', 'sample-skill-poll-keep', '1.0.0')
    )
    h.setLocalSkills([entry])

    // SSE unsupported (404), so announcements rely on 10s foreground polling.
    const streamTeamNotifications = vi
      .fn()
      .mockRejectedValue(new TeamApiError('server-error', 'not found', 404))
    Object.assign(h.api, { streamTeamNotifications })

    let announcementRev = '1'
    h.api.syncTeamNotifications.mockImplementation(async () => ({
      enabled: true,
      server_time: '2026-12-16T08:00:00Z',
      announcement_revision: announcementRev,
      skills_revision: '1',
      skills_enabled: true
    }))
    h.api.listTeamAnnouncements.mockImplementation(async () => ({
      announcement_revision: announcementRev,
      server_time: '2026-12-16T08:00:00Z',
      unread_count: announcementRev === '2' ? 1 : 0,
      next_expiry_at: null,
      next_cursor: null,
      items:
        announcementRev === '2'
          ? [
              {
                id: 'ann_poll_unpostponed',
                title: 'Timely Polled Notice',
                priority: 'important',
                publisher: 'Team Admin',
                published_at: '2026-12-16T08:00:45Z',
                expires_at: null,
                read_at: null
              }
            ]
          : []
    }))
    h.teamSkill.mockRejectedValue(
      new TeamApiError('server-error', 'skill forbidden', 403, 'FORBIDDEN')
    )

    h.setView(makeAuthenticatedView())
    await vi.advanceTimersByTimeAsync(10)
    await vi.waitFor(() => {
      expect(h.teamSkill).toHaveBeenCalledTimes(1)
      expect(h.service.getSnapshot().syncing).toBe(false)
    })

    // Advance 30s so skill lookup hits 403 a second time and enters 60s cooldown.
    await vi.advanceTimersByTimeAsync(30_000)
    await vi.waitFor(() => {
      expect(h.teamSkill).toHaveBeenCalledTimes(2)
      expect(h.service.getSnapshot().syncing).toBe(false)
    })

    // Trigger local catalog changes every 9s during the 60s skill cooldown while an urgent
    // announcement becomes available at +10s. Polling MUST NOT be starved!
    announcementRev = '2'
    await vi.advanceTimersByTimeAsync(9_000)
    h.service.handleLocalSkillsChanged()
    await vi.advanceTimersByTimeAsync(2_000)
    await vi.waitFor(() => {
      expect(h.service.getSnapshot().announcementRevision).toBe('2')
    })
    expect(h.service.getSnapshot().notice?.importantAnnouncementCount).toBe(1)
    expect(h.teamSkill).toHaveBeenCalledTimes(2)

    h.service.dispose()
  })

  it('resets SSE unsupported state when switching accounts across an unreachable transition', async () => {
    const h = makeHarness(tempRoot)

    const streamTeamNotifications = vi
      .fn()
      // Account A's server returns 404 (SSE unsupported).
      .mockRejectedValueOnce(new TeamApiError('server-error', 'not found', 404))
      // Account B's server supports SSE.
      .mockImplementationOnce(
        (
          _serverUrl: string,
          _token: string,
          handlers: { onReady: () => void; onSync: () => void },
          signal: AbortSignal
        ) => {
          handlers.onReady()
          return new Promise<void>((_resolve, reject) => {
            signal.addEventListener(
              'abort',
              () => reject(new TeamApiError('cancelled', 'aborted')),
              {
                once: true
              }
            )
          })
        }
      )
    Object.assign(h.api, { streamTeamNotifications })

    h.api.syncTeamNotifications.mockResolvedValue({
      enabled: true,
      server_time: '2026-12-16T08:00:00Z',
      announcement_revision: '1',
      skills_revision: '0',
      skills_enabled: false
    })
    h.api.listTeamAnnouncements.mockResolvedValue({
      announcement_revision: '1',
      server_time: '2026-12-16T08:00:00Z',
      unread_count: 0,
      next_expiry_at: null,
      next_cursor: null,
      items: []
    })

    // Account A connects -> SSE returns 404 -> marks unsupported for Account A.
    h.setView(
      makeAuthenticatedView({ accountId: 'acc_a', serverUrl: 'https://team-a.example.com' })
    )
    await vi.advanceTimersByTimeAsync(50)
    expect(streamTeamNotifications).toHaveBeenCalledTimes(1)

    // Flap through unreachable, then sign in as Account B.
    h.setView({ state: 'unreachable', serverUrl: 'https://team-a.example.com' })
    h.setView(
      makeAuthenticatedView({ accountId: 'acc_b', serverUrl: 'https://team-b.example.com' }),
      2
    )
    await vi.advanceTimersByTimeAsync(50)

    // Account B MUST NOT inherit Account A's unsupported=true state and MUST connect SSE!
    expect(streamTeamNotifications).toHaveBeenCalledTimes(2)

    h.service.dispose()
  })

  it('rejects a stale in-flight first-page sync after Load more commits and preserves loaded pages on same-revision reruns', async () => {
    const h = makeHarness(tempRoot)

    let resolveInFlightPage1: ((page: TeamAnnouncementListResponse) => void) | undefined
    let announcementRev = '1'
    h.api.syncTeamNotifications.mockImplementation(async () => ({
      enabled: true,
      server_time: '2026-12-16T08:00:05Z',
      announcement_revision: announcementRev,
      skills_revision: '0',
      skills_enabled: false
    }))
    h.api.markTeamAnnouncementRead.mockResolvedValueOnce({
      id: 'ann_p1',
      read_at: '2026-12-16T08:00:02Z'
    })

    h.api.listTeamAnnouncements.mockImplementation((_url, _token, options) => {
      if (options?.cursor === 'cur_page_2') {
        return Promise.resolve({
          announcement_revision: '1',
          server_time: '2026-12-16T08:00:03Z',
          unread_count: 1,
          next_expiry_at: null,
          next_cursor: null,
          items: [
            {
              id: 'ann_p2',
              title: 'Loaded Page 2 Notice',
              priority: 'normal',
              publisher: 'Team Admin',
              published_at: '2026-12-16T07:00:00Z',
              expires_at: null,
              read_at: null
            }
          ]
        })
      }
      const callIndex = h.api.listTeamAnnouncements.mock.calls.length
      if (callIndex === 1) {
        return Promise.resolve({
          announcement_revision: '1',
          server_time: '2026-12-16T08:00:00Z',
          unread_count: 2,
          next_expiry_at: null,
          next_cursor: 'cur_page_2',
          items: [
            {
              id: 'ann_p1',
              title: 'Page 1 Notice',
              priority: 'normal',
              publisher: 'Team Admin',
              published_at: '2026-12-16T07:59:00Z',
              expires_at: null,
              read_at: null
            }
          ]
        })
      }
      if (callIndex === 2) {
        // Background first-page sync stays in flight while the user triggers Load more.
        return new Promise<TeamAnnouncementListResponse>((resolve) => {
          resolveInFlightPage1 = resolve
        })
      }
      if (announcementRev === '2') {
        return Promise.resolve({
          announcement_revision: '2',
          server_time: '2026-12-16T08:00:20Z',
          unread_count: 2,
          next_expiry_at: null,
          next_cursor: 'cur_rev2_p2',
          items: [
            {
              id: 'ann_rev2_urgent',
              title: 'New Revision 2 Urgent',
              priority: 'important',
              publisher: 'Team Admin',
              published_at: '2026-12-16T08:00:18Z',
              expires_at: null,
              read_at: null
            }
          ]
        })
      }
      return Promise.resolve({
        announcement_revision: '1',
        server_time: '2026-12-16T08:00:05Z',
        unread_count: 1,
        next_expiry_at: null,
        next_cursor: 'cur_page_2',
        items: [
          {
            id: 'ann_p1',
            title: 'Page 1 Notice',
            priority: 'normal',
            publisher: 'Team Admin',
            published_at: '2026-12-16T07:59:00Z',
            expires_at: null,
            read_at: '2026-12-16T08:00:02Z'
          }
        ]
      })
    })

    h.setView(makeAuthenticatedView())
    await vi.advanceTimersByTimeAsync(10)
    expect(h.service.getSnapshot().announcements.map((a) => a.id)).toEqual(['ann_p1'])
    expect(h.service.getSnapshot().hasMoreAnnouncements).toBe(true)

    // Mark page-1 item read -> starts background first-page sync (call #2, hangs in flight).
    await h.service.markAnnouncementRead('ann_p1', h.service.getSnapshot().connectionKey)
    await vi.advanceTimersByTimeAsync(10)
    expect(resolveInFlightPage1).toBeDefined()

    // While first-page sync is in flight, user loads page 2 -> merges ann_p2 and clears nextCursor.
    await h.service.loadMoreAnnouncements()
    expect(h.service.getSnapshot().announcements.map((a) => a.id)).toEqual(['ann_p1', 'ann_p2'])
    expect(h.service.getSnapshot().hasMoreAnnouncements).toBe(false)

    // Stale in-flight first-page sync resolves now -> MUST skip rather than discarding ann_p2!
    resolveInFlightPage1?.({
      announcement_revision: '1',
      server_time: '2026-12-16T08:00:02Z',
      unread_count: 1,
      next_expiry_at: null,
      next_cursor: 'cur_page_2',
      items: [
        {
          id: 'ann_p1',
          title: 'Page 1 Notice',
          priority: 'normal',
          publisher: 'Team Admin',
          published_at: '2026-12-16T07:59:00Z',
          expires_at: null,
          read_at: '2026-12-16T08:00:02Z'
        }
      ]
    })
    await vi.advanceTimersByTimeAsync(50)
    expect(h.service.getSnapshot().announcements.map((a) => a.id)).toEqual(['ann_p1', 'ann_p2'])
    expect(h.service.getSnapshot().hasMoreAnnouncements).toBe(false)

    // After the 150ms rerun completes on the same revision 1, page 2 and pagination state stay intact.
    await vi.advanceTimersByTimeAsync(200)
    expect(h.service.getSnapshot().announcements.map((a) => a.id)).toEqual(['ann_p1', 'ann_p2'])
    expect(h.service.getSnapshot().hasMoreAnnouncements).toBe(false)

    // When server advances to revision 2, pagination cleanly resets to revision 2's page 1.
    announcementRev = '2'
    await vi.advanceTimersByTimeAsync(10_500)
    expect(h.service.getSnapshot().announcements.map((a) => a.id)).toEqual(['ann_rev2_urgent'])
    expect(h.service.getSnapshot().hasMoreAnnouncements).toBe(true)
    expect(h.service.getSnapshot().notice?.importantAnnouncementCount).toBe(1)

    h.service.dispose()
  })
})
