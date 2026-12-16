// @vitest-environment jsdom
import { cleanup, fireEvent, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeAll, expect, it, vi } from 'vitest'
import { render } from '@testing-library/react'
import type { TeamLiteratureSummary } from '../../../../../shared/team-literature'
import type { TeamLiteratureController } from '../team/useTeamLiterature'
import { LiteratureShareToTeamDialog } from './LiteratureShareToTeamDialog'

afterEach(cleanup)
beforeAll(() => {
  Element.prototype.scrollIntoView = vi.fn()
})

const summary: TeamLiteratureSummary = {
  quota_bytes: 1024,
  used_bytes: 0,
  max_attachment_bytes: 1024,
  active_item_count: 1,
  trash_item_count: 0,
  collections: [
    {
      id: 'collection-1',
      parent_id: null,
      name: 'Shared methods',
      description: '',
      revision: 1,
      owner_user_id: 'user-1',
      active_item_count: 1,
      created_at: '2024-01-01T00:00:00.000Z',
      updated_at: '2024-01-01T00:00:00.000Z'
    }
  ],
  journal_datasets: [],
  citation_styles: []
}

const controllerWith = (
  execute: TeamLiteratureController['execute']
): TeamLiteratureController => ({
  team: undefined,
  connectionKey: 'team:connection',
  isAuthenticated: true,
  isTeamAdmin: false,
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

it('shares personal references with private reading data excluded', async () => {
  const execute = vi.fn(async () => ({
    ok: true as const,
    data: {
      items: [
        {
          localItemId: 'local-1',
          remoteItemId: 'remote-1',
          reused: false,
          attachmentsUploaded: 2
        }
      ]
    }
  }))
  const onShared = vi.fn()
  render(
    <LiteratureShareToTeamDialog
      open
      controller={controllerWith(execute as unknown as TeamLiteratureController['execute'])}
      localItemIds={['local-1']}
      collections={summary.collections}
      onClose={vi.fn()}
      onShared={onShared}
    />
  )

  expect(screen.getByText(/Team · Example Lab/)).not.toBeNull()
  expect(
    screen.getByText(
      'Personal reading status, rating, personal notes, and Open-Science PDF annotations are excluded. Original PDF files are uploaded unchanged, including any annotations embedded inside the file.'
    )
  ).not.toBeNull()
  expect(
    screen
      .getByRole('switch', { name: 'Include PDF and supplemental attachments' })
      .getAttribute('aria-checked')
  ).toBe('true')
  fireEvent.click(screen.getByRole('checkbox', { name: /Shared methods/ }))
  fireEvent.click(screen.getByRole('button', { name: 'Share 1 reference' }))
  await waitFor(() =>
    expect(execute).toHaveBeenCalledWith({
      action: 'shareFromLocal',
      localItemIds: ['local-1'],
      collectionIds: ['collection-1'],
      includeAttachments: true,
      duplicatePolicy: 'update-existing'
    })
  )
  expect(await screen.findByText('Share complete')).not.toBeNull()
  expect(screen.getByText('Shared 1, reused 0.')).not.toBeNull()
  expect(screen.getByText('Uploaded 2 attachments.')).not.toBeNull()
  expect(onShared).toHaveBeenCalledOnce()
})
