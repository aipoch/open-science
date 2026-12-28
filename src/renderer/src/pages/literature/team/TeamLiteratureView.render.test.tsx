// @vitest-environment jsdom
import { createLiteratureTestRenderer } from '../../../../../../test/renderer/literature'
import { TooltipProvider } from '@/components/ui/tooltip'
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeAll, expect, it, vi } from 'vitest'
import { create } from 'zustand'
import { WEB_EVENT_SURFACE_ATTRIBUTE } from '../../../../../shared/web-event-connection'
import { WEB_CALLER_LOCATION_ATTRIBUTE } from '../../../../../shared/web-caller-location'
import {
  teamLiteratureSummarySchema,
  type TeamLiteratureResponse,
  type TeamLiteratureSummary
} from '../../../../../shared/team-literature'
import { TeamSidebarSection, type TeamLiteratureTarget } from './TeamSidebarSection'
import { TeamLiteratureView } from './TeamLiteratureView'
import {
  resetTeamLiteratureSyncMemory,
  useTeamConnection,
  useTeamLiterature,
  type TeamLiteratureController
} from './useTeamLiterature'

afterEach(() => {
  cleanup()
  resetTeamLiteratureSyncMemory()
})
beforeAll(() => {
  Element.prototype.scrollIntoView = vi.fn()
  Element.prototype.hasPointerCapture = vi.fn(() => false)
  Element.prototype.setPointerCapture = vi.fn()
  Element.prototype.releasePointerCapture = vi.fn()
})

const summary: TeamLiteratureSummary = {
  quota_bytes: 5 * 1024 * 1024 * 1024,
  used_bytes: 1024 * 1024 * 1024,
  max_attachment_bytes: 110 * 1024 * 1024,
  active_item_count: 1,
  trash_item_count: 2,
  collections: [],
  journal_datasets: [],
  citation_styles: []
}

const team = {
  state: 'authenticated' as const,
  accountId: 'user-1',
  accountName: 'Ada',
  orgId: 'org-1'
}

const row: TeamLiteratureResponse['list']['items'][number] = {
  item: {
    itemType: 'journalArticle',
    title: 'Shared paper',
    abstract: 'A shared abstract.',
    issued_text: '2024',
    issued_year: 2024,
    container_title: 'Shared journal',
    short_title: '',
    language: 'en',
    rights: '',
    url: '',
    accessed_at: null,
    citation_key: null,
    extra: '',
    creators: [{ id: 'user-1', display_name: 'Ada' }],
    identifiers: [{ scheme: 'doi', value: '10.1234/team' }],
    type_fields: {},
    collection_ids: [],
    id: 'item-1',
    status: 'active',
    metadata_revision: 2,
    deleted_at: null,
    created_at: '2024-01-01T00:00:00.000Z',
    updated_at: '2024-01-02T00:00:00.000Z'
  },
  owner: { id: 'user-1', display_name: 'Ada' },
  updated_by: { id: 'user-1', display_name: 'Ada' },
  attachments: [],
  user_state: { reading_status: 'unread', rating: 0, personal_note: '', updated_at: null },
  has_pdf: true,
  has_overview: true,
  retracted: true,
  can_delete: true,
  localLink: { localItemId: 'local-1', syncedMetadataRevision: 1, hasRemoteUpdate: true },
  cachedAttachmentIds: []
}

const projectState = { projects: [], isLoaded: true, loadProjects: vi.fn(async () => {}) }
const navigationState = {
  startPdfReadingConversation: vi.fn(() => true),
  startPdfReadingConversations: vi.fn(() => true)
}
const useProjectStore = Object.assign(
  <Value,>(selector: (state: typeof projectState) => Value) => selector(projectState),
  { getState: () => projectState }
)
const useNavigationStore = Object.assign(
  <Value,>(selector: (state: typeof navigationState) => Value) => selector(navigationState),
  { getState: () => navigationState }
)
const useSettingsStore = create(() => ({ team }))
const teamCommand = vi.fn()
const getLiterature = vi.fn()
const studySnapshot = vi.fn()

const { render, renderHook } = createLiteratureTestRenderer({
  api: { literature: { get: getLiterature, studySnapshot, team: teamCommand } } as never,
  getPreviewFormatForFile: () => 'pdf',
  useProjectStore: useProjectStore as never,
  useNavigationStore: useNavigationStore as never,
  useSettingsStore: useSettingsStore as never,
  onRecovered: () => () => {}
})

const controllerWith = (
  execute: TeamLiteratureController['execute']
): TeamLiteratureController => ({
  team,
  connectionKey: 'team:connection',
  isAuthenticated: true,
  isTeamAdmin: true,
  orgName: 'Example Lab',
  currentUserId: 'user-1',
  summary,
  summaryLoading: false,
  summaryError: undefined,
  status: 'synced',
  syncedResources: undefined,
  refreshSummary: vi.fn(async () => summary),
  execute,
  errorMessage: (code) => String(code)
})

const target: TeamLiteratureTarget = { kind: 'all' }

const openRowMenu = async (title: string): Promise<void> => {
  const trigger = screen.getByRole('button', { name: `Actions for ${title}` })
  await act(async () => {
    trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
  })
}

it('renders team quota and rows, patches private reading status, and gates destructive actions', async () => {
  const execute = vi.fn(async (request: { action: string }) => {
    if (request.action === 'list')
      return { ok: true, data: { total: 1, page: 1, page_size: 25, items: [row] } }
    if (request.action === 'patch') return { ok: true, data: row }
    if (request.action === 'delete') return { ok: true, data: {} }
    if (request.action === 'materializeToLocal')
      return {
        ok: true,
        data: {
          localItemId: 'local-1',
          created: true,
          synced: false,
          syncedMetadataRevision: 2
        }
      }
    return { ok: false, error: 'unavailable' }
  }) as unknown as TeamLiteratureController['execute']

  render(
    <TeamLiteratureView
      controller={controllerWith(execute)}
      target={target}
      onSelectTarget={vi.fn()}
      onBack={vi.fn()}
      onPreview={vi.fn()}
    />
  )

  expect(await screen.findByText('Shared paper')).not.toBeNull()
  expect(screen.getByText(/Example Lab/)).not.toBeNull()
  for (const label of ['Retracted', 'Shared AI overview', 'Team update available', 'Ada'])
    expect(screen.getByText(label)).not.toBeNull()
  expect(screen.getByText(/used/).textContent).toContain('1.0 GB')
  expect(screen.getByText('1 active reference')).not.toBeNull()
  expect(screen.getByText('2 in trash')).not.toBeNull()

  fireEvent.click(screen.getByRole('combobox', { name: 'Reading status: Shared paper' }))
  fireEvent.click(await screen.findByRole('option', { name: 'Read' }))
  await waitFor(() =>
    expect(execute).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'patch',
        itemId: 'item-1',
        userState: { readingStatus: 'read' }
      })
    )
  )

  fireEvent.click(screen.getByRole('checkbox', { name: 'Select Shared paper' }))
  expect(screen.getByText('1 reference selected')).not.toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Save to personal library' }))
  await waitFor(() =>
    expect(execute).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'materializeToLocal',
        itemId: 'item-1',
        includeAttachments: true
      })
    )
  )

  await openRowMenu('Shared paper')
  fireEvent.click(await screen.findByRole('menuitem', { name: 'Move to trash' }))
  await waitFor(() =>
    expect(execute).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'delete', itemId: 'item-1' })
    )
  )
})

it('can sync a shared overview even when the local bibliography is up to date', async () => {
  const current = {
    ...row,
    retracted: false,
    localLink: { localItemId: 'local-1', syncedMetadataRevision: 2, hasRemoteUpdate: false }
  }
  const execute = vi.fn(async (request: { action: string }) => {
    if (request.action === 'list')
      return { ok: true, data: { total: 1, page: 1, page_size: 25, items: [current] } }
    if (request.action === 'get') return { ok: true, data: current }
    if (request.action === 'materializeToLocal')
      return {
        ok: true,
        data: { localItemId: 'local-1', created: false, synced: false, syncedMetadataRevision: 2 }
      }
    return { ok: false, error: 'unavailable' }
  }) as unknown as TeamLiteratureController['execute']
  render(
    <TeamLiteratureView
      controller={controllerWith(execute)}
      target={target}
      onSelectTarget={vi.fn()}
      onBack={vi.fn()}
      onPreview={vi.fn()}
    />
  )

  fireEvent.click(await screen.findByRole('button', { name: /^Shared paper/ }))
  fireEvent.click(await screen.findByRole('button', { name: 'Sync team update' }))
  expect(await screen.findByText('Saved to your personal library.')).not.toBeNull()
  await waitFor(() =>
    expect(execute).toHaveBeenCalledWith({
      action: 'materializeToLocal',
      itemId: 'item-1',
      syncIfOutdated: true
    })
  )
})

it('does not publish a team overview as if it were generated locally', async () => {
  const execute = vi.fn(async (request: { action: string }) => {
    if (request.action === 'list')
      return { ok: true, data: { total: 1, page: 1, page_size: 25, items: [row] } }
    if (request.action === 'get') return { ok: true, data: row }
    return { ok: false, error: 'unavailable' }
  }) as unknown as TeamLiteratureController['execute']
  getLiterature.mockResolvedValueOnce({ id: 'local-1', metadataRevision: 1, attachments: [] })
  studySnapshot.mockResolvedValueOnce({
    sharedLanguage: 'zh-Hans',
    sections: { results: 'Shared' }
  })
  render(
    <TeamLiteratureView
      controller={controllerWith(execute)}
      target={target}
      onSelectTarget={vi.fn()}
      onBack={vi.fn()}
      onPreview={vi.fn()}
    />
  )

  fireEvent.click(await screen.findByRole('button', { name: /^Shared paper/ }))
  fireEvent.click(await screen.findByRole('button', { name: 'Update shared AI overview' }))
  expect(
    await screen.findByText('Generate an AI overview for the local reference first.')
  ).toBeTruthy()
  expect(execute).not.toHaveBeenCalledWith(expect.objectContaining({ action: 'patch' }))
})

it('enables authenticated team commands on local Web only', () => {
  const root = document.documentElement
  const previous = [WEB_EVENT_SURFACE_ATTRIBUTE, WEB_CALLER_LOCATION_ATTRIBUTE].map(
    (key) => [key, root.getAttribute(key)] as const
  )
  try {
    root.setAttribute(WEB_EVENT_SURFACE_ATTRIBUTE, 'true')
    root.setAttribute(WEB_CALLER_LOCATION_ATTRIBUTE, 'remote')
    teamCommand.mockClear().mockResolvedValue({ ok: false, error: 'unavailable' })
    const remote = renderHook(() => useTeamLiterature())
    expect(remote.result.current.isAuthenticated).toBe(false)
    expect(teamCommand).not.toHaveBeenCalled()
    remote.unmount()
    root.setAttribute(WEB_CALLER_LOCATION_ATTRIBUTE, 'local')
    const local = renderHook(() => useTeamConnection())
    expect(local.result.current.isAuthenticated).toBe(true)
  } finally {
    for (const [key, value] of previous) {
      if (value === null) root.removeAttribute(key)
      else root.setAttribute(key, value)
    }
  }
})

it.each(['org_admin', 'member'] as const)(
  'keeps team collection navigation and gates creation and trash actions for %s',
  async (role) => {
    teamCommand.mockImplementation(async (request: { action: string }) => {
      if (request.action === 'summary')
        return {
          ok: true,
          data: teamLiteratureSummarySchema.parse({
            ...summary,
            role,
            org_name: ' Example Lab ',
            collections: [
              {
                id: 'team-collection',
                parent_id: null,
                name: 'Shared reading',
                description: '',
                revision: 1,
                owner_user_id: 'user-1',
                active_item_count: 3,
                created_at: row.item.created_at,
                updated_at: row.item.updated_at
              }
            ]
          })
        }
      if (request.action === 'list')
        return { ok: true, data: { total: 1, page: 1, page_size: 25, items: [row] } }
      if (request.action === 'createCollection') return { ok: true, data: {} }
      return {
        ok: true,
        data: { journalsSynced: 0, journalsRemoved: 0, stylesSynced: 0, stylesRemoved: 0 }
      }
    })
    function TeamLibrary(): React.JSX.Element {
      const controller = useTeamLiterature()
      const trash = { kind: 'trash' } as const
      return (
        <>
          <TeamSidebarSection
            controller={controller}
            selected={trash}
            collapsed={false}
            navButtonClassName="w-full px-3"
            onSelect={vi.fn()}
          />
          <TeamLiteratureView
            controller={controller}
            target={trash}
            onSelectTarget={vi.fn()}
            onBack={vi.fn()}
            onPreview={vi.fn()}
          />
        </>
      )
    }
    render(<TeamLibrary />, { wrapper: TooltipProvider })
    expect(await screen.findByRole('button', { name: 'Team · Example Lab' })).not.toBeNull()
    const collection = screen.getByRole('button', { name: 'Shared reading' })
    const all = screen.getByRole('button', { name: 'All team literature' })
    const trash = screen.getByRole('button', { name: 'Team trash' })
    expect(collection.className).toBe(all.className)
    expect(within(collection).getByText('3').className).toBe(
      within(trash).getByText(String(summary.trash_item_count)).className
    )
    expect(
      screen.queryByRole('button', { name: 'Collection actions for Shared reading' })
    ).toBeNull()
    if (role === 'org_admin') {
      fireEvent.click(screen.getByRole('button', { name: 'New team collection' }))
      const dialog = await screen.findByRole('dialog', { name: 'New team collection' })
      fireEvent.change(within(dialog).getByRole('textbox', { name: 'Name' }), {
        target: { value: 'New reading' }
      })
      fireEvent.click(within(dialog).getByRole('button', { name: 'Create' }))
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
      expect(teamCommand).toHaveBeenCalledWith(
        expect.objectContaining({ action: 'createCollection', name: 'New reading', parentId: null })
      )
    } else {
      expect(screen.queryByRole('button', { name: 'New team collection' })).toBeNull()
    }

    expect(await screen.findByText('Shared paper')).not.toBeNull()
    await openRowMenu('Shared paper')
    expect(await screen.findByRole('menuitem', { name: 'Restore' })).not.toBeNull()
    expect(Boolean(screen.queryByRole('menuitem', { name: 'Delete permanently' }))).toBe(
      role === 'org_admin'
    )
  }
)

it('shares the summary and discards a previous account response after switching', async () => {
  const adminSummary = { ...summary, role: 'org_admin' as const, org_name: 'Example Lab' }
  const memberSummary = { ...summary, role: 'member' as const, org_name: 'Other Lab' }
  const stale = Promise.withResolvers<{ ok: true; data: TeamLiteratureSummary }>()
  teamCommand.mockImplementation(async (request: { action: string }) =>
    request.action === 'summary'
      ? { ok: true, data: useSettingsStore.getState().team === team ? adminSummary : memberSummary }
      : {
          ok: true,
          data: { journalsSynced: 0, journalsRemoved: 0, stylesSynced: 0, stylesRemoved: 0 }
        }
  )
  const { result } = renderHook(() => ({
    controller: useTeamLiterature(),
    connection: useTeamConnection()
  }))
  try {
    await waitFor(() => expect(result.current.connection.isTeamAdmin).toBe(true))
    expect(result.current.connection.summary).toBe(adminSummary)

    teamCommand.mockReturnValueOnce(stale.promise)
    act(() => {
      void result.current.controller.refreshSummary()
    })
    act(() => useSettingsStore.setState({ team: { ...team, accountId: 'other-user' } }))
    expect(result.current.connection.isTeamAdmin).toBe(false)
    expect(result.current.connection.summary).toBeUndefined()
    await waitFor(() => expect(result.current.connection.summary).toBe(memberSummary))

    await act(async () => stale.resolve({ ok: true, data: adminSummary }))
    expect(result.current.controller.isTeamAdmin).toBe(false)
    expect(result.current.connection.orgName).toBe('Other Lab')
    act(resetTeamLiteratureSyncMemory)
    expect(result.current.connection.summary).toBeUndefined()
  } finally {
    cleanup()
    useSettingsStore.setState({ team })
  }
})

it('syncs resources uploaded after the client connected when the team is refreshed', async () => {
  let remote = summary
  const synced = { journalsSynced: 0, journalsRemoved: 0, stylesSynced: 0, stylesRemoved: 0 }
  teamCommand.mockImplementation(async (request: { action: string }) =>
    request.action === 'summary' ? { ok: true, data: { ...remote } } : { ok: true, data: synced }
  )
  const onResourcesSynced = vi.fn()
  const { result } = renderHook(() => useTeamLiterature({ onResourcesSynced }))
  await waitFor(() => expect(onResourcesSynced).toHaveBeenCalledTimes(1))

  remote = {
    ...summary,
    citation_styles: [
      {
        id: 'style',
        style_id: 'urn:style:uploaded',
        title: 'Uploaded style',
        summary: '',
        rights: '',
        sha256: 'a'.repeat(64),
        size_bytes: 10,
        created_at: row.item.created_at,
        updated_at: row.item.updated_at
      }
    ]
  }
  await act(async () => {
    await result.current.refreshSummary()
  })
  await waitFor(() => expect(onResourcesSynced).toHaveBeenCalledTimes(2))
  await act(async () => {
    await result.current.refreshSummary()
  })
  expect(onResourcesSynced).toHaveBeenCalledTimes(2)
})

it('renders cyclic team collections without overflowing the call stack', async () => {
  teamCommand.mockImplementation(async (request: { action: string }) => {
    if (request.action === 'summary') {
      return {
        ok: true,
        data: teamLiteratureSummarySchema.parse({
          ...summary,
          org_name: 'Example Lab',
          collections: [
            {
              id: 'col-a',
              parent_id: 'col-b',
              name: 'Cycle Alpha',
              description: '',
              revision: 1,
              owner_user_id: 'user-1',
              active_item_count: 1,
              created_at: row.item.created_at,
              updated_at: row.item.updated_at
            },
            {
              id: 'col-b',
              parent_id: 'col-a',
              name: 'Cycle Beta',
              description: '',
              revision: 1,
              owner_user_id: 'user-1',
              active_item_count: 2,
              created_at: row.item.created_at,
              updated_at: row.item.updated_at
            },
            {
              id: 'col-self',
              parent_id: 'col-self',
              name: 'Self Cycle',
              description: '',
              revision: 1,
              owner_user_id: 'user-1',
              active_item_count: 3,
              created_at: row.item.created_at,
              updated_at: row.item.updated_at
            }
          ]
        })
      }
    }
    return {
      ok: true,
      data: { journalsSynced: 0, journalsRemoved: 0, stylesSynced: 0, stylesRemoved: 0 }
    }
  })
  function SidebarHarness(): React.JSX.Element {
    const controller = useTeamLiterature()
    return (
      <TeamSidebarSection
        controller={controller}
        selected={{ kind: 'all' }}
        collapsed={false}
        navButtonClassName="w-full px-3"
        onSelect={vi.fn()}
      />
    )
  }
  render(<SidebarHarness />, { wrapper: TooltipProvider })
  expect(await screen.findByRole('button', { name: 'Cycle Alpha' })).not.toBeNull()
  expect(screen.getByRole('button', { name: 'Cycle Beta' })).not.toBeNull()
  expect(screen.getByRole('button', { name: 'Self Cycle' })).not.toBeNull()
})

it('clears previous team rows and selections immediately when switching authenticated connections', async () => {
  const executeA = vi.fn(async (request: { action: string }) => {
    if (request.action === 'list') {
      return { ok: true, data: { total: 1, page: 1, page_size: 25, items: [row] } }
    }
    return { ok: false, error: 'unavailable' }
  }) as unknown as TeamLiteratureController['execute']
  const executeB = vi.fn(async () => ({
    ok: false,
    error: 'network'
  })) as unknown as TeamLiteratureController['execute']

  const makeController = (
    connectionKey: string,
    orgName: string,
    execute: TeamLiteratureController['execute']
  ): TeamLiteratureController => ({
    ...controllerWith(execute),
    connectionKey,
    orgName
  })

  const view = render(
    <TeamLiteratureView
      controller={makeController('conn-a', 'Example Lab', executeA)}
      target={{ kind: 'all' }}
      onSelectTarget={vi.fn()}
      onBack={vi.fn()}
      onPreview={vi.fn()}
    />,
    { wrapper: TooltipProvider }
  )
  expect(await screen.findByText('Shared paper')).not.toBeNull()
  fireEvent.click(screen.getByRole('checkbox', { name: 'Select Shared paper' }))
  expect(screen.getByText('1 reference selected')).not.toBeNull()

  view.rerender(
    <TeamLiteratureView
      controller={makeController('conn-b', 'Other Lab', executeB)}
      target={{ kind: 'all' }}
      onSelectTarget={vi.fn()}
      onBack={vi.fn()}
      onPreview={vi.fn()}
    />
  )
  await waitFor(() => expect(screen.queryByText('Shared paper')).toBeNull())
  expect(screen.queryByText('1 reference selected')).toBeNull()
})
