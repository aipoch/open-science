// @vitest-environment jsdom
import { createLiteratureTestRenderer } from '../../../../../../test/renderer/literature'
import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeAll, expect, it, vi } from 'vitest'
import type {
  TeamLiteratureResponse,
  TeamLiteratureSummary
} from '../../../../../shared/team-literature'
import type { TeamLiteratureTarget } from './TeamSidebarSection'
import { TeamLiteratureView } from './TeamLiteratureView'
import type { TeamLiteratureController } from './useTeamLiterature'

afterEach(cleanup)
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
  orgId: 'org-1',
  role: 'org_admin' as const,
  orgName: 'Helix Lab'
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

const { render } = createLiteratureTestRenderer({
  api: { literature: { get: vi.fn() } } as never,
  getPreviewFormatForFile: () => 'pdf',
  useProjectStore: useProjectStore as never,
  useNavigationStore: useNavigationStore as never,
  onRecovered: () => () => {}
})

const controllerWith = (
  execute: TeamLiteratureController['execute'],
  overrides: Partial<TeamLiteratureController> = {}
): TeamLiteratureController => ({
  team,
  connectionKey: 'team:connection',
  isAuthenticated: true,
  isTeamAdmin: true,
  orgName: 'Helix Lab',
  currentUserId: 'user-1',
  summary,
  summaryLoading: false,
  summaryError: undefined,
  status: 'synced',
  syncedResources: undefined,
  refreshSummary: vi.fn(async () => summary),
  execute,
  errorMessage: (code) => String(code),
  ...overrides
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
  expect(screen.getByText(/Helix Lab/)).not.toBeNull()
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

it('hides admin-only permanent deletion for members', async () => {
  const execute = vi.fn(async (request: { action: string }) => {
    if (request.action === 'list')
      return { ok: true, data: { total: 1, page: 1, page_size: 25, items: [row] } }
    return { ok: true, data: {} }
  }) as unknown as TeamLiteratureController['execute']
  render(
    <TeamLiteratureView
      controller={controllerWith(execute, { isTeamAdmin: false })}
      target={{ kind: 'trash' }}
      onSelectTarget={vi.fn()}
      onBack={vi.fn()}
      onPreview={vi.fn()}
    />
  )
  expect(await screen.findByText('Shared paper')).not.toBeNull()
  await openRowMenu('Shared paper')
  expect(await screen.findByRole('menuitem', { name: 'Restore' })).not.toBeNull()
  expect(screen.queryByRole('menuitem', { name: 'Delete permanently' })).toBeNull()
})
