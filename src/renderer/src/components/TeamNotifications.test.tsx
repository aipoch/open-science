// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { EMPTY_TEAM_NOTIFICATION_SNAPSHOT } from '../../../shared/team-notifications'
import { useNavigationStore } from '@/stores/navigation-store'
import { useNotificationInboxStore } from '@/stores/notification-inbox-store'
import { useTeamNotificationsStore } from '@/stores/team-notifications-store'
import { NotificationBell } from './NotificationBell'
import { TeamNotificationLiveToast } from './TeamNotificationLiveToast'
import { TeamAnnouncementDetailDialog } from './TeamNotificationsPanel'

const initialInbox = useNotificationInboxStore.getState()
const initialTeam = useTeamNotificationsStore.getState()
const initialNav = useNavigationStore.getState()

describe('NotificationBell Team tab & TeamNotificationLiveToast', () => {
  beforeEach(() => {
    useNotificationInboxStore.setState({
      ...initialInbox,
      status: 'ready',
      revision: 1,
      unreadCount: 1,
      latestSequence: 1,
      items: [
        {
          id: 'task_1',
          sequence: 1,
          dedupeKey: 'task:1',
          kind: 'task.completed',
          originId: 'task_1',
          title: 'Task finished',
          summary: 'Finished running.',
          createdAt: Date.now()
        }
      ],
      refresh: vi.fn().mockResolvedValue(undefined),
      markRead: vi.fn().mockResolvedValue(undefined),
      markAllRead: vi.fn().mockResolvedValue(undefined)
    })
    useTeamNotificationsStore.setState({
      ...initialTeam,
      hydrated: true,
      snapshot: EMPTY_TEAM_NOTIFICATION_SNAPSHOT
    })
  })

  afterEach(() => {
    cleanup()
    useNotificationInboxStore.setState(initialInbox)
    useTeamNotificationsStore.setState(initialTeam)
    useNavigationStore.setState(initialNav)
    vi.restoreAllMocks()
  })

  it('hides the Team tab when team notifications are not ready', () => {
    render(<NotificationBell />)
    fireEvent.click(screen.getByRole('button', { name: /Messages/i }))
    expect(screen.queryByRole('tab', { name: /Team/i })).toBeNull()
    expect(screen.getByRole('button', { name: /Mark all read/i })).toBeTruthy()
  })

  it('shows Tasks and Team tabs, keeps Mark all read scoped to Tasks, opens announcement detail and marks read, and deep-links skills', async () => {
    const markAllRead = vi.fn().mockResolvedValue(undefined)
    const ackSkillChanges = vi.fn().mockResolvedValue(undefined)
    const getDetail = vi.fn().mockResolvedValue({
      ok: true as const,
      announcement: {
        id: 'ann_1',
        title: 'Notice 1',
        body: 'First paragraph.\nSecond paragraph.',
        priority: 'important' as const,
        publisher: 'Team Admin',
        published_at: '2026-12-16T08:00:00Z',
        expires_at: null,
        read_at: null
      }
    })
    const markRead = vi.fn().mockResolvedValue({
      ok: true as const,
      id: 'ann_1',
      readAt: '2026-12-16T08:01:00Z'
    })
    const openResourceCenter = vi.fn(
      (_origin: unknown, _intent: unknown, afterNavigate?: () => void) => afterNavigate?.()
    )

    useNotificationInboxStore.setState({ markAllRead })
    useNavigationStore.setState({ view: 'home', openResourceCenter })
    useTeamNotificationsStore.setState({
      ackSkillChanges,
      getDetail,
      markRead,
      snapshot: {
        revision: 1,
        status: 'ready',
        connectionKey: '["authenticated","https://team.example.com","org_1","usr_1"]',
        serverUrl: 'https://team.example.com',
        orgId: 'org_1',
        accountId: 'usr_1',
        syncing: false,
        syncError: false,
        lastSyncedAt: '2026-12-16T08:00:00Z',
        announcementRevision: '1',
        skillsEnabled: true,
        announcements: [
          {
            id: 'ann_1',
            title: 'Notice 1',
            priority: 'important',
            publisher: 'Team Admin',
            published_at: '2026-12-16T08:00:00Z',
            expires_at: null,
            read_at: null
          }
        ],
        unreadAnnouncementCount: 1,
        hasMoreAnnouncements: false,
        loadingMoreAnnouncements: false,
        skillChanges: [
          {
            kind: 'update',
            dedupeKey: 'update:skl_1:1.3.0',
            skillId: 'skl_1',
            localSkillId: 'local_skill_a',
            skillName: 'sample-skill-a',
            displayName: 'Sample Skill A',
            installedVersion: '1.2.0',
            latestVersion: '1.3.0',
            changelog: 'Updated release notes'
          },
          {
            kind: 'removed',
            dedupeKey: 'removed:skl_2:removed',
            skillId: 'skl_2',
            localSkillId: 'local_skill_b',
            skillName: 'sample-skill-b',
            displayName: 'Sample Skill B',
            installedVersion: '1.0.0'
          }
        ],
        unseenSkillChangeKeys: ['update:skl_1:1.3.0', 'removed:skl_2:removed'],
        hasBadgeDot: true
      }
    })

    render(<NotificationBell />)
    fireEvent.click(screen.getByRole('button', { name: /Messages/i }))

    // Mark all read only acts on Tasks tab.
    fireEvent.click(screen.getByRole('button', { name: /Mark all read/i }))
    expect(markAllRead).toHaveBeenCalledTimes(1)

    // Switch to Team tab -> acknowledges unseen skill dots without marking announcements read.
    fireEvent.click(screen.getByRole('tab', { name: /Team/i }))
    await waitFor(() => {
      expect(ackSkillChanges).toHaveBeenCalledWith(
        ['update:skl_1:1.3.0', 'removed:skl_2:removed'],
        useTeamNotificationsStore.getState().snapshot.connectionKey
      )
    })
    expect(markRead).not.toHaveBeenCalled()
    expect(screen.queryByRole('button', { name: /Mark all read/i })).toBeNull()

    // Click announcement -> fetches detail and marks read once displayed.
    fireEvent.click(screen.getByText('Notice 1'))
    await waitFor(() => {
      expect(getDetail).toHaveBeenCalledWith(
        'ann_1',
        useTeamNotificationsStore.getState().snapshot.connectionKey
      )
      expect(markRead).toHaveBeenCalledWith(
        'ann_1',
        useTeamNotificationsStore.getState().snapshot.connectionKey
      )
    })
    expect(screen.getByText(/First paragraph\./)).toBeTruthy()
    fireEvent.click(screen.getAllByRole('button', { name: /Close/i })[0])

    // Reopen Team tab and click update skill -> deep-links to Team Marketplace.
    fireEvent.click(screen.getByRole('button', { name: /Messages/i }))
    fireEvent.click(screen.getByText('Sample Skill A'))
    expect(openResourceCenter).toHaveBeenCalledWith(
      'notification',
      {
        resource: 'skills',
        teamMarketplace: true,
        teamSkillId: 'skl_1'
      },
      expect.any(Function)
    )

    // Reopen Team tab and click removed skill -> opens local skill detail.
    fireEvent.click(screen.getByRole('button', { name: /Messages/i }))
    fireEvent.click(screen.getByText('Sample Skill B'))
    expect(openResourceCenter).toHaveBeenCalledWith(
      'notification',
      {
        resource: 'skills',
        skillId: 'local_skill_b'
      },
      expect.any(Function)
    )
  })

  it('shows merged in-app toast only when window has focus', async () => {
    vi.spyOn(document, 'hasFocus').mockReturnValue(true)
    render(<TeamNotificationLiveToast />)

    useTeamNotificationsStore.setState({
      snapshot: {
        ...EMPTY_TEAM_NOTIFICATION_SNAPSHOT,
        revision: 2,
        status: 'ready',
        connectionKey: 'conn_1',
        notice: {
          id: 'conn_1:1',
          connectionKey: 'conn_1',
          importantAnnouncementCount: 1,
          newSkillCount: 0,
          newCaseCount: 0,
          skillUpdateCount: 1,
          skillRemovedCount: 0,
          firstAnnouncementTitle: 'Important Notice',
          firstSkillName: 'Sample Skill A'
        }
      }
    })

    await waitFor(() => {
      expect(screen.getByTestId('team-notification-live-toast')).toBeTruthy()
    })
    expect(screen.getByText('New team updates')).toBeTruthy()
    expect(screen.getByText('Important Notice')).toBeTruthy()
  })

  it('does not mark a broadcast read after the user switches accounts during a navigation prompt', async () => {
    let confirmNavigation: (() => void) | undefined
    useNavigationStore.setState({
      openResourceCenter: (_origin, _intent, afterNavigate) => {
        confirmNavigation = afterNavigate
        return false
      }
    })
    const markRead = vi.fn()
    useTeamNotificationsStore.setState({
      markRead,
      snapshot: {
        ...EMPTY_TEAM_NOTIFICATION_SNAPSHOT,
        status: 'ready',
        connectionKey: 'account-a#1',
        announcements: [
          {
            id: 'broadcast',
            kind: 'skill_uploaded',
            title: 'New team workflow',
            priority: 'normal',
            publisher: 'Admin',
            published_at: '2026-12-16T08:00:00Z',
            expires_at: null,
            read_at: null
          }
        ]
      }
    })
    render(<NotificationBell />)
    fireEvent.click(screen.getByRole('button', { name: /Messages/i }))
    fireEvent.click(screen.getByRole('tab', { name: /Team/i }))
    fireEvent.click(screen.getByText('New team workflow'))
    expect(confirmNavigation).toBeDefined()
    act(() => {
      useTeamNotificationsStore.setState(({ snapshot }) => ({
        snapshot: { ...snapshot, connectionKey: 'account-b#2' }
      }))
    })
    await act(async () => confirmNavigation?.())
    expect(markRead).not.toHaveBeenCalled()
  })

  it('closes an expired detail even when the revision is unchanged and there are more pages', async () => {
    const onClose = vi.fn()
    const serverNow = Date.parse('2026-12-16T08:00:00Z')
    const row = {
      id: 'a',
      title: 'Expiring',
      priority: 'normal' as const,
      publisher: 'Admin',
      published_at: '2026-12-16T07:00:00Z',
      expires_at: new Date(serverNow + 60_000).toISOString(),
      read_at: '2026-12-16T07:01:00Z'
    }
    const getDetail = vi
      .fn()
      .mockResolvedValue({ ok: true, announcement: { ...row, body: 'Temporary body' } })
    useTeamNotificationsStore.setState({
      getDetail,
      snapshot: {
        ...EMPTY_TEAM_NOTIFICATION_SNAPSHOT,
        status: 'ready',
        connectionKey: 'login',
        serverClockOffsetMs: serverNow - Date.now(),
        announcementRevision: '8',
        announcements: [row],
        hasMoreAnnouncements: true
      }
    })
    render(
      <TeamAnnouncementDetailDialog announcementId="a" connectionKey="login" onClose={onClose} />
    )
    await screen.findByText('Temporary body')
    expect(onClose).not.toHaveBeenCalled()
    act(() => {
      useTeamNotificationsStore.setState(({ snapshot }) => ({
        snapshot: {
          ...snapshot,
          revision: 2,
          announcements: [],
          serverClockOffsetMs: serverNow + 61_000 - Date.now()
        }
      }))
    })
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('keeps Page 2+ announcement detail dialog open when markRead refreshes Page 1, and closes on later revocation', async () => {
    const connKey = '["authenticated","https://team.example.com","org_1","usr_1"]'
    const getDetail = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true as const,
        announcement: {
          id: 'ann_25',
          title: 'Page 2 Notice',
          body: 'Detailed body on page two.',
          priority: 'normal' as const,
          publisher: 'Team Admin',
          published_at: '2026-12-16T07:00:00Z',
          expires_at: null,
          read_at: null
        }
      })
      .mockResolvedValueOnce({
        ok: false as const,
        code: 'not-found' as const
      })

    const markRead = vi.fn().mockImplementation(async () => {
      // Simulate main-process Page 1 reload after markRead dropping Page 2+ items from snapshot.announcements.
      useTeamNotificationsStore.setState((current) => ({
        snapshot: {
          ...current.snapshot,
          revision: 3,
          announcementRevision: '6',
          unreadAnnouncementCount: 0,
          hasMoreAnnouncements: true,
          announcements: [
            {
              id: 'ann_1',
              title: 'Page 1 Notice',
              priority: 'normal',
              publisher: 'Team Admin',
              published_at: '2026-12-16T08:00:00Z',
              expires_at: null,
              read_at: '2026-12-16T08:00:30Z'
            }
          ]
        }
      }))
      return { ok: true as const, id: 'ann_25', readAt: '2026-12-16T08:01:00Z' }
    })

    useNotificationInboxStore.setState({ unreadCount: 0, items: [] })
    useTeamNotificationsStore.setState({
      getDetail,
      markRead,
      snapshot: {
        ...EMPTY_TEAM_NOTIFICATION_SNAPSHOT,
        revision: 2,
        status: 'ready',
        connectionKey: connKey,
        announcementRevision: '5',
        unreadAnnouncementCount: 1,
        hasMoreAnnouncements: true,
        hasBadgeDot: true,
        announcements: [
          {
            id: 'ann_1',
            title: 'Page 1 Notice',
            priority: 'normal',
            publisher: 'Team Admin',
            published_at: '2026-12-16T08:00:00Z',
            expires_at: null,
            read_at: '2026-12-16T08:00:30Z'
          },
          {
            id: 'ann_25',
            title: 'Page 2 Notice',
            priority: 'normal',
            publisher: 'Team Admin',
            published_at: '2026-12-16T07:00:00Z',
            expires_at: null,
            read_at: null
          }
        ]
      }
    })

    render(<NotificationBell />)
    // When task unread count is 0 and team has unread items, aria-label announces unread team updates.
    const bellTrigger = screen.getByRole('button', { name: 'Messages, unread team updates' })
    fireEvent.click(bellTrigger)

    // Keyboard ArrowRight switches from Tasks tab to Team tab and links tabpanel.
    const tasksTab = screen.getByRole('tab', { name: /Tasks/i })
    fireEvent.keyDown(tasksTab.parentElement!, { key: 'ArrowRight' })
    expect(screen.getByRole('tab', { name: /Team/i }).getAttribute('aria-selected')).toBe('true')
    expect(screen.getByRole('tabpanel')).toBeTruthy()

    // Open Page 2 announcement -> markRead resets snapshot.announcements to Page 1 only, dialog stays open
    // without firing a redundant second detail fetch for our own markRead revision bump.
    fireEvent.click(screen.getByText('Page 2 Notice'))
    await waitFor(() => {
      expect(markRead).toHaveBeenCalledWith('ann_25', connKey)
      expect(getDetail).toHaveBeenCalledTimes(1)
    })
    expect(screen.getByText('Detailed body on page two.')).toBeTruthy()

    // Subsequent revocation bumps announcementRevision -> single background verification closes the dialog.
    useTeamNotificationsStore.setState((current) => ({
      snapshot: {
        ...current.snapshot,
        revision: 4,
        announcementRevision: '7'
      }
    }))
    await waitFor(() => {
      expect(getDetail).toHaveBeenCalledTimes(2)
      expect(screen.queryByText('Detailed body on page two.')).toBeNull()
    })
  })

  it('does not re-pop historical notice on initial window hydration and pops subsequent live notices', async () => {
    vi.spyOn(document, 'hasFocus').mockReturnValue(true)
    useTeamNotificationsStore.setState({
      hydrated: false,
      snapshot: EMPTY_TEAM_NOTIFICATION_SNAPSHOT
    })
    render(<TeamNotificationLiveToast />)

    // First hydration carries a historical notice from an earlier poll.
    useTeamNotificationsStore.setState({
      hydrated: true,
      snapshot: {
        ...EMPTY_TEAM_NOTIFICATION_SNAPSHOT,
        revision: 5,
        status: 'ready',
        connectionKey: 'conn_1',
        notice: {
          id: 'conn_1:1',
          connectionKey: 'conn_1',
          importantAnnouncementCount: 1,
          newSkillCount: 0,
          newCaseCount: 0,
          skillUpdateCount: 0,
          skillRemovedCount: 0,
          firstAnnouncementTitle: 'Historical Notice'
        }
      }
    })

    expect(screen.queryByTestId('team-notification-live-toast')).toBeNull()

    // A genuinely new notice arriving after hydration pops immediately.
    useTeamNotificationsStore.setState({
      hydrated: true,
      snapshot: {
        ...EMPTY_TEAM_NOTIFICATION_SNAPSHOT,
        revision: 6,
        status: 'ready',
        connectionKey: 'conn_1',
        notice: {
          id: 'conn_1:2',
          connectionKey: 'conn_1',
          importantAnnouncementCount: 1,
          newSkillCount: 0,
          newCaseCount: 0,
          skillUpdateCount: 0,
          skillRemovedCount: 0,
          firstAnnouncementTitle: 'Fresh Important Notice'
        }
      }
    })

    await waitFor(() => {
      expect(screen.getByTestId('team-notification-live-toast')).toBeTruthy()
    })
    expect(screen.getByText('Fresh Important Notice')).toBeTruthy()
  })

  it('deep-links skill_uploaded and case_shared notifications after navigation approval, marks them read, and renders specific live toast titles', async () => {
    vi.spyOn(document, 'hasFocus').mockReturnValue(true)
    let allowNavigation = false
    const openResourceCenter = vi.fn(
      (_origin: unknown, _intent: unknown, afterNavigate?: () => void) => {
        if (allowNavigation) afterNavigate?.()
      }
    )
    useNavigationStore.setState({ openResourceCenter })
    const markRead = vi.fn().mockResolvedValue({
      ok: true as const,
      id: 'ann_skill_new',
      readAt: '2026-12-16T08:05:00Z'
    })

    useNotificationInboxStore.setState({ unreadCount: 0, items: [] })
    useTeamNotificationsStore.setState({
      hydrated: true,
      markRead,
      snapshot: {
        ...EMPTY_TEAM_NOTIFICATION_SNAPSHOT,
        revision: 1,
        status: 'ready',
        connectionKey: 'conn_1',
        unreadAnnouncementCount: 2,
        hasBadgeDot: true,
        announcements: [
          {
            id: 'ann_skill_new',
            kind: 'skill_uploaded',
            target_id: 'skl_42',
            target_name: 'Sample Workflow Skill',
            title: 'New team skill: Sample Workflow Skill',
            priority: 'normal',
            publisher: 'Teammate A',
            published_at: '2026-12-16T08:00:00Z',
            expires_at: null,
            read_at: null
          },
          {
            id: 'ann_case_new',
            kind: 'case_shared',
            target_id: 'case_42',
            target_name: 'Sample Shared Study',
            title: 'New team case: Sample Shared Study',
            priority: 'normal',
            publisher: 'Teammate B',
            published_at: '2026-12-16T07:59:00Z',
            expires_at: null,
            read_at: null
          }
        ]
      }
    })

    render(
      <>
        <NotificationBell />
        <TeamNotificationLiveToast />
      </>
    )

    fireEvent.click(screen.getByRole('button', { name: 'Messages, unread team updates' }))
    fireEvent.click(screen.getByRole('tab', { name: /Team/i }))

    // When a dirty Workspace preview guard declines navigation, markRead must NOT fire prematurely.
    fireEvent.click(screen.getByText('New team skill: Sample Workflow Skill'))
    expect(markRead).not.toHaveBeenCalled()

    // Once navigation is approved, afterNavigate closes the panel and marks the item read.
    allowNavigation = true
    fireEvent.click(screen.getByText('New team skill: Sample Workflow Skill'))

    expect(markRead).toHaveBeenCalledWith('ann_skill_new', 'conn_1')
    expect(openResourceCenter).toHaveBeenLastCalledWith(
      'notification',
      {
        resource: 'skills',
        teamMarketplace: true,
        teamSkillId: 'skl_42'
      },
      expect.any(Function)
    )

    fireEvent.click(screen.getByRole('button', { name: 'Messages, unread team updates' }))
    fireEvent.click(screen.getByText('New team case: Sample Shared Study'))

    expect(markRead).toHaveBeenCalledWith('ann_case_new', 'conn_1')
    expect(openResourceCenter).toHaveBeenLastCalledWith(
      'notification',
      {
        resource: 'marketplace',
        teamSource: true,
        teamCaseId: 'case_42'
      },
      expect.any(Function)
    )

    useTeamNotificationsStore.setState((current) => ({
      snapshot: {
        ...current.snapshot,
        revision: 2,
        notice: {
          id: 'conn_1:10',
          connectionKey: 'conn_1',
          importantAnnouncementCount: 0,
          newSkillCount: 0,
          newCaseCount: 1,
          skillUpdateCount: 0,
          skillRemovedCount: 0,
          firstNewCaseName: 'Sample Shared Study'
        }
      }
    }))

    await waitFor(() => {
      expect(screen.getByText('New team case shared')).toBeTruthy()
      expect(screen.getByText('Sample Shared Study')).toBeTruthy()
    })
  })

  it('ignores out-of-order snapshot revisions and forwards online recovery events in useTeamNotificationsStore', async () => {
    let changedListener: ((snap: typeof EMPTY_TEAM_NOTIFICATION_SNAPSHOT) => void) | undefined
    const notifyOnline = vi.fn().mockResolvedValue(undefined)
    const getSnapshot = vi.fn().mockResolvedValue({
      ...EMPTY_TEAM_NOTIFICATION_SNAPSHOT,
      revision: 3,
      status: 'ready' as const,
      connectionKey: 'conn_1'
    })
    const prevApi = (window as unknown as { api?: unknown }).api
    ;(window as unknown as { api: unknown }).api = {
      ...(typeof prevApi === 'object' && prevApi !== null ? prevApi : {}),
      settings: {
        ...((prevApi as { settings?: Record<string, unknown> })?.settings ?? {}),
        teamNotificationsGetSnapshot: getSnapshot,
        teamNotificationsNotifyOnline: notifyOnline,
        onTeamNotificationsChanged: (cb: typeof changedListener) => {
          changedListener = cb
          return () => {
            changedListener = undefined
          }
        }
      }
    }

    try {
      useTeamNotificationsStore.setState({
        hydrated: false,
        snapshot: EMPTY_TEAM_NOTIFICATION_SNAPSHOT
      })
      const unlisten = useTeamNotificationsStore.getState().listen()
      await waitFor(() => {
        expect(useTeamNotificationsStore.getState().snapshot.revision).toBe(3)
      })

      // Out-of-order revision 2 must not overwrite revision 3.
      changedListener?.({
        ...EMPTY_TEAM_NOTIFICATION_SNAPSHOT,
        revision: 2,
        status: 'idle'
      })
      expect(useTeamNotificationsStore.getState().snapshot.revision).toBe(3)
      expect(useTeamNotificationsStore.getState().snapshot.status).toBe('ready')

      window.dispatchEvent(new Event('online'))
      expect(notifyOnline).toHaveBeenCalledTimes(1)
      unlisten()
    } finally {
      ;(window as unknown as { api?: unknown }).api = prevApi
    }
  })

  it('renders announcement body as safe Markdown with HTTPS-only images and blocks HTTP, raw HTML, and unsafe URLs', async () => {
    const markdownBody = [
      '## Release Notes',
      '',
      '- **Bold update** with `inline-code`',
      '- [Read guide](https://example.org/docs)',
      '- [Unsafe link](javascript:alert(1))',
      '- ![Sample chart](https://example.org/chart.png)',
      '- ![Plain HTTP image](http://example.org/insecure.png)',
      '- ![Unsafe image](data:image/svg+xml,<svg/>)',
      '',
      '<script>window.__xss = true</script><div>Raw HTML</div>'
    ].join('\n')

    const getDetail = vi.fn().mockResolvedValue({
      ok: true,
      announcement: {
        id: 'ann_md_1',
        title: 'Sample Markdown Notice',
        body: markdownBody,
        priority: 'normal' as const,
        publisher: 'Workspace Admin',
        published_at: '2026-12-16T08:00:00Z',
        expires_at: null,
        read_at: '2026-12-16T08:05:00Z'
      }
    })
    useTeamNotificationsStore.setState({
      hydrated: true,
      snapshot: {
        ...EMPTY_TEAM_NOTIFICATION_SNAPSHOT,
        revision: 1,
        status: 'ready',
        connectionKey: 'conn_1',
        announcements: [
          {
            id: 'ann_md_1',
            title: 'Sample Markdown Notice',
            priority: 'normal',
            publisher: 'Workspace Admin',
            published_at: '2026-12-16T08:00:00Z',
            expires_at: null,
            read_at: '2026-12-16T08:05:00Z'
          }
        ]
      },
      getDetail
    })

    const { container } = render(
      <TeamAnnouncementDetailDialog
        announcementId="ann_md_1"
        connectionKey="conn_1"
        onClose={vi.fn()}
      />
    )

    await waitFor(() => {
      expect(screen.getByRole('heading', { name: 'Release Notes' })).toBeTruthy()
    })

    expect(screen.getByText('Bold update').tagName).toBe('STRONG')
    expect(screen.getByText('inline-code').tagName).toBe('CODE')

    const safeLink = screen.getByRole('link', { name: 'Read guide' }) as HTMLAnchorElement
    expect(safeLink.href).toBe('https://example.org/docs')
    expect(safeLink.target).toBe('_blank')
    expect(safeLink.rel).toBe('noopener noreferrer')

    // Unsafe javascript: links must be rendered as inert text, not clickable links.
    expect(screen.queryByRole('link', { name: 'Unsafe link' })).toBeNull()
    expect(screen.getByText('Unsafe link')).toBeTruthy()

    // Safe HTTPS Markdown images render as lazy no-referrer <img> elements and fall back on load error.
    const safeImg = screen.getByRole('img', { name: 'Sample chart' }) as HTMLImageElement
    expect(safeImg.src).toBe('https://example.org/chart.png')
    expect(safeImg.getAttribute('referrerpolicy')).toBe('no-referrer')

    fireEvent.error(safeImg)
    expect(screen.queryByRole('img', { name: 'Sample chart' })).toBeNull()
    expect(screen.getByText('[Sample chart]')).toBeTruthy()

    // Plain HTTP and non-HTTPS image schemes (such as data: SVG) must remain blocked as inert badges.
    expect(document.querySelector('img[src^="http://"]')).toBeNull()
    expect(screen.getByText('[Plain HTTP image]')).toBeTruthy()
    expect(document.querySelector('img[src^="data:"]')).toBeNull()
    expect(screen.getByText('[Unsafe image]')).toBeTruthy()

    // Raw HTML tags must be skipped, not injected into DOM.
    expect(container.querySelector('script')).toBeNull()
    expect(document.querySelector('script')).toBeNull()
  })

  it('clears pending markRead state on success so subsequent revocation still verifies and closes the dialog', async () => {
    const onClose = vi.fn()
    const getDetail = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true as const,
        announcement: {
          id: 'ann_p1',
          title: 'Page 1 Unread Notice',
          body: 'Still present after optimistic markRead.',
          priority: 'normal' as const,
          publisher: 'Team Admin',
          published_at: '2026-12-16T08:00:00Z',
          expires_at: null,
          read_at: null
        }
      })
      .mockResolvedValueOnce({
        ok: false as const,
        code: 'not-found' as const
      })

    const markRead = vi.fn().mockImplementation(async () => {
      // Simulate real main-process optimistic update: item stays in snapshot.announcements.
      useTeamNotificationsStore.setState((current) => ({
        snapshot: {
          ...current.snapshot,
          revision: 2,
          unreadAnnouncementCount: 0,
          announcements: current.snapshot.announcements.map((item) =>
            item.id === 'ann_p1' ? { ...item, read_at: '2026-12-16T08:01:00Z' } : item
          )
        }
      }))
      return { ok: true as const, id: 'ann_p1', readAt: '2026-12-16T08:01:00Z' }
    })

    useTeamNotificationsStore.setState({
      hydrated: true,
      getDetail,
      markRead,
      snapshot: {
        ...EMPTY_TEAM_NOTIFICATION_SNAPSHOT,
        revision: 1,
        status: 'ready',
        connectionKey: 'conn_1',
        announcementRevision: '5',
        unreadAnnouncementCount: 1,
        hasMoreAnnouncements: true,
        announcements: [
          {
            id: 'ann_p1',
            title: 'Page 1 Unread Notice',
            priority: 'normal',
            publisher: 'Team Admin',
            published_at: '2026-12-16T08:00:00Z',
            expires_at: null,
            read_at: null
          }
        ]
      }
    })

    render(
      <TeamAnnouncementDetailDialog
        announcementId="ann_p1"
        connectionKey="conn_1"
        onClose={onClose}
      />
    )

    await waitFor(() => {
      expect(markRead).toHaveBeenCalledWith('ann_p1', 'conn_1')
      expect(screen.getByText('Still present after optimistic markRead.')).toBeTruthy()
    })
    expect(getDetail).toHaveBeenCalledTimes(1)
    expect(onClose).not.toHaveBeenCalled()

    // Later revocation removes ann_p1 and bumps announcementRevision while more pages still exist.
    // Pending markRead state must already be cleared so the first revocation check is not skipped.
    useTeamNotificationsStore.setState((current) => ({
      snapshot: {
        ...current.snapshot,
        revision: 3,
        announcementRevision: '6',
        hasMoreAnnouncements: true,
        announcements: []
      }
    }))

    await waitFor(() => {
      expect(getDetail).toHaveBeenCalledTimes(2)
      expect(onClose).toHaveBeenCalledTimes(1)
    })
  })
})
