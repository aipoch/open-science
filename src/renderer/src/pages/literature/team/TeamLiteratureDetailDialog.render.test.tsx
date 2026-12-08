// @vitest-environment jsdom
import { createLiteratureTestRenderer } from '../../../../../../test/renderer/literature'
import { cleanup, fireEvent, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeAll, expect, it, vi } from 'vitest'
import {
  teamLiteratureAttachmentSchema,
  type TeamLiteratureItemDetail,
  type TeamLiteratureSummary
} from '../../../../../shared/team-literature'
import { TeamLiteratureDetailDialog } from './TeamLiteratureDetailDialog'
import type { TeamLiteratureController } from './useTeamLiterature'

afterEach(cleanup)
beforeAll(() => {
  Element.prototype.scrollIntoView = vi.fn()
})

const { render } = createLiteratureTestRenderer({
  api: { literature: { get: vi.fn() } } as never,
  getPreviewFormatForFile: () => 'pdf',
  onRecovered: () => () => {}
})

const summary: TeamLiteratureSummary = {
  quota_bytes: 1024,
  used_bytes: 0,
  max_attachment_bytes: 1024,
  active_item_count: 1,
  trash_item_count: 0,
  collections: [],
  journal_datasets: [],
  citation_styles: []
}

const detail: TeamLiteratureItemDetail & { cachedAttachmentIds: string[] } = {
  item: {
    itemType: 'journalArticle',
    title: 'Shared paper',
    abstract: 'The shared abstract.',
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
    metadata_revision: 1,
    deleted_at: null,
    created_at: '2024-01-01T00:00:00.000Z',
    updated_at: '2024-01-02T00:00:00.000Z'
  },
  owner: { id: 'user-1', display_name: 'Ada' },
  updated_by: { id: 'user-1', display_name: 'Ada' },
  attachments: [],
  user_state: { reading_status: 'unread', rating: 0, personal_note: '', updated_at: null },
  has_pdf: false,
  has_overview: false,
  retracted: false,
  can_delete: true,
  cachedAttachmentIds: []
}

const latest: TeamLiteratureItemDetail = {
  ...detail,
  item: { ...detail.item, title: 'Latest team title', metadata_revision: 2 }
}

const controllerWith = (
  execute: TeamLiteratureController['execute']
): TeamLiteratureController => ({
  team: {
    state: 'authenticated',
    accountId: 'user-1',
    accountName: 'Ada',
    orgId: 'org-1',
    role: 'org_admin',
    orgName: 'Helix Lab'
  },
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
  errorMessage: (code) => String(code)
})

it.each([
  { isTeamAdmin: false, canDeleteItem: false },
  { isTeamAdmin: false, canDeleteItem: true },
  { isTeamAdmin: true, canDeleteItem: false }
])(
  'uses attachment ACLs before the item and admin fallbacks (%j)',
  async ({ isTeamAdmin, canDeleteItem }) => {
    const attachment: TeamLiteratureItemDetail['attachments'][number] = {
      id: 'attachment-1',
      kind: 'fullText',
      title: 'Shared PDF',
      filename: 'allowed.pdf',
      content_type: 'application/pdf',
      size_bytes: 1,
      sha256: 'a'.repeat(64),
      page_count: null,
      created_at: detail.item.created_at
    }
    const execute = vi.fn().mockResolvedValue({
      ok: true,
      data: {
        ...detail,
        can_delete: canDeleteItem,
        attachments: [
          { ...attachment, can_delete: true },
          { ...attachment, id: 'attachment-2', filename: 'denied.pdf', can_delete: false },
          { ...attachment, id: 'attachment-3', filename: 'legacy.pdf' }
        ].map((entry) => teamLiteratureAttachmentSchema.parse(entry))
      }
    })
    render(
      <TeamLiteratureDetailDialog
        itemId="item-1"
        controller={{ ...controllerWith(execute), isTeamAdmin }}
        onClose={vi.fn()}
        onChanged={vi.fn()}
        onPreview={vi.fn()}
        onLinkToProject={vi.fn()}
        onSaveToPersonal={vi.fn()}
        onReadWithAgent={vi.fn()}
      />
    )

    expect(await screen.findByRole('button', { name: 'Delete allowed.pdf' })).not.toBeNull()
    expect(screen.getByText(/denied\.pdf/)).not.toBeNull()
    expect(screen.queryByRole('button', { name: 'Delete denied.pdf' })).toBeNull()
    expect(Boolean(screen.queryByRole('button', { name: 'Delete legacy.pdf' }))).toBe(
      isTeamAdmin || canDeleteItem
    )
  }
)

it('resolves a metadata revision conflict with the latest team revision', async () => {
  const execute = vi.fn(async (request: { action: string; expectedMetadataRevision?: number }) => {
    if (request.action === 'get') return { ok: true, data: detail }
    if (request.action === 'patch' && request.expectedMetadataRevision === 1)
      return {
        ok: false,
        error: 'REVISION_CONFLICT',
        conflict: { current_item: latest }
      }
    if (request.action === 'patch')
      return {
        ok: true,
        data: {
          ...detail,
          item: { ...detail.item, title: 'My revised title', metadata_revision: 3 }
        }
      }
    return { ok: false, error: 'unavailable' }
  }) as unknown as TeamLiteratureController['execute']

  render(
    <TeamLiteratureDetailDialog
      itemId="item-1"
      controller={controllerWith(execute)}
      onClose={vi.fn()}
      onChanged={vi.fn()}
      onPreview={vi.fn()}
      onLinkToProject={vi.fn()}
      onSaveToPersonal={vi.fn()}
      onReadWithAgent={vi.fn()}
    />
  )

  expect(await screen.findByText('Only visible to you')).not.toBeNull()
  expect(screen.getByText('The shared abstract.')).not.toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Edit metadata' }))
  fireEvent.change(screen.getByRole('textbox', { name: 'Title' }), {
    target: { value: 'My revised title' }
  })
  fireEvent.click(screen.getByRole('button', { name: 'Save' }))

  expect(await screen.findByText('Resolve metadata conflict')).not.toBeNull()
  expect(screen.getByText('Latest team version')).not.toBeNull()
  expect(screen.getByText('Latest team title')).not.toBeNull()
  expect(screen.getByText('My revised title')).not.toBeNull()

  fireEvent.click(screen.getByRole('button', { name: 'Overwrite with my changes' }))
  await waitFor(() =>
    expect(execute).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'patch',
        itemId: 'item-1',
        expectedMetadataRevision: 2
      })
    )
  )
})
