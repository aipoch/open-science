// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { PackageAttachmentGroup } from '../../../../../shared/package-attachment'
import { useNavigationStore } from '@/stores/navigation-store'
import { usePreviewWorkbenchStore } from '@/stores/preview-workbench-store'
import { previewLeaveGuards, workbenchPreviewGuardScope } from '@/stores/preview-leave-guard'
import { useSpecialistStore } from '@/stores/specialist-store'
import {
  openWorkspaceTab,
  previewTab,
  removeWorkspaceTab,
  useWorkspaceTabs,
  type WorkspaceTabs
} from '@/stores/workspace-tabs-store'
import {
  openPackageGuide,
  packagePreviewId
} from '@/lib/package-attachments/package-attachment-actions'
import { PackageGuidePreview } from './PackageGuidePreview'

const note = {
  id: 'att_note',
  name: 'introduction.md',
  originalName: 'introduction.md',
  sha256: 'a'.repeat(64),
  mimeType: 'text/markdown',
  categoryId: null,
  addedAt: '2026-12-02T08:09:00Z',
  size: 256
}
const data = {
  ...note,
  id: 'att_data',
  name: 'data.csv',
  originalName: 'data.csv',
  categoryId: 'cat_data',
  mimeType: 'text/csv'
}
const group: PackageAttachmentGroup = {
  title: 'Study',
  readOnly: true,
  index: {
    schemaVersion: 1,
    projectId: 'p',
    sessionId: 's',
    revision: 1,
    files: [note, data],
    categories: [{ id: 'cat_data', name: 'Measurements', createdAt: note.addedAt }],
    resourceReferences: [
      { kind: 'connector', id: 'pubmed', name: 'PubMed' },
      { kind: 'specialist', id: 'missing', name: 'Missing specialist' }
    ]
  }
}
const list = vi.fn<() => Promise<PackageAttachmentGroup[]>>()
const props = { projectId: 'p', sessionId: 's', isActive: true }
const button = (name: string): HTMLElement => screen.getByRole('button', { name })
const layout = (): WorkspaceTabs => useWorkspaceTabs.getState().projects.p

beforeEach(() => {
  list.mockReset().mockResolvedValue([group])
  vi.stubGlobal('api', { packageAttachments: { list } })
  useWorkspaceTabs.setState({ projects: {} })
  usePreviewWorkbenchStore.setState({
    activeProjectId: 'p',
    items: [],
    activeItemId: undefined,
    panelState: 'collapsed'
  })
})
afterEach(() => {
  cleanup()
  localStorage.clear()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

it('keeps the source guide and moved files in their panes and opens closed files in the center', async () => {
  openPackageGuide('p', 's')
  const guide = layout().preview.active!
  const ready = vi.fn()
  render(<PackageGuidePreview {...props} onReady={ready} />)
  await screen.findByText('Study')
  expect(ready).toHaveBeenCalledWith(group)
  const viewport = '[data-slot="scroll-area-viewport"]'
  expect(button('introduction.md').closest(viewport)).toBeNull()
  expect(button('data.csv').closest(viewport)).not.toBeNull()
  expect(layout().preview.tabs).toEqual([guide])
  const csv = previewTab(packagePreviewId(group.index, data))
  fireEvent.click(button('Measurements'))
  expect(button('Measurements').getAttribute('aria-expanded')).toBe('false')
  fireEvent.click(button('Measurements'))
  fireEvent.click(button('data.csv'))
  expect(layout().conversation.active).toBe(csv)
  expect(button('data.csv').getAttribute('aria-current')).toBe('true')
  fireEvent.click(button('introduction.md'))
  const intro = layout().conversation.active
  expect(button('data.csv').getAttribute('aria-description')).toBe('256 B')
  expect(button('data.csv').textContent).not.toMatch(/Center pane|Right pane/)
  act(() => {
    openWorkspaceTab('p', csv, 'preview')
    openPackageGuide('p', 's')
  })
  expect(button('data.csv').getAttribute('aria-description')).toBe('256 B')
  expect(button('data.csv').textContent).not.toMatch(/Center pane|Right pane/)
  const before = layout().preview.tabs
  fireEvent.click(button('data.csv'))
  expect(layout().preview).toEqual({ tabs: before, active: csv })
  expect(layout().conversation.active).toBe(intro)
  act(() => {
    usePreviewWorkbenchStore.getState().removeItem(packagePreviewId(group.index, data))
    // Mirror the workspace's removal subscription when rendering the guide alone.
    useWorkspaceTabs.getState().update('p', (tabs) => removeWorkspaceTab(tabs, csv))
    openPackageGuide('p', 's')
  })
  fireEvent.click(button('data.csv'))
  expect(layout().conversation.active).toBe(csv)
  expect(layout().preview.tabs).toEqual([guide])
})

it('never falls back to another Session or a writable draft for an empty import', async () => {
  list.mockResolvedValue([
    { ...group, readOnly: false },
    { ...group, index: { ...group.index, sessionId: 'other' } }
  ])
  const open = vi.spyOn(useNavigationStore.getState(), 'openSession').mockReturnValue(true)
  render(<PackageGuidePreview {...props} />)
  await screen.findByText('No attachments to display')
  expect(screen.queryByText('data.csv')).toBeNull()
  fireEvent.click(button('Open conversation'))
  expect(open).toHaveBeenCalledExactlyOnceWith('p', 's', 'user')
})

it('keeps a failed index recoverable and resolves references without installing them', async () => {
  list.mockRejectedValueOnce(new Error('offline'))
  vi.spyOn(useSpecialistStore.getState(), 'load').mockRejectedValue(new Error('offline'))
  render(<PackageGuidePreview {...props} />)
  await screen.findByText('Could not load package attachments')
  fireEvent.click(button('Retry'))
  await screen.findByText('Study')
  fireEvent.click(button('Missing specialist'))
  await screen.findByText('Unavailable')
  fireEvent.click(button('Dismiss error'))
  expect(screen.queryByText('Unavailable')).toBeNull()
  fireEvent.click(button('PubMed'))
  await waitFor(() => expect(layout()?.conversation.active).toBeDefined())
  expect(usePreviewWorkbenchStore.getState().items).toMatchObject([
    {
      toolKind: 'marketplace',
      resourceDetailRequest: { resource: 'connectors', view: { kind: 'detail', id: 'pubmed' } }
    }
  ])
})

it('refreshes a cached index when a second package arrives in the same project', async () => {
  const second = { ...group, title: 'Second', index: { ...group.index, sessionId: 'second' } }
  list.mockResolvedValueOnce([group]).mockResolvedValueOnce([group, second])
  render(<PackageGuidePreview {...props} />)
  await screen.findByText('Study')
  const ready = vi.fn()
  render(<PackageGuidePreview {...props} sessionId="second" onReady={ready} />)
  await screen.findByText('Second')
  await waitFor(() => expect(ready).toHaveBeenCalledExactlyOnceWith(second))
  expect(list).toHaveBeenCalledTimes(2)
})

it('leaves both panes unchanged when the active editor refuses to close', async () => {
  openPackageGuide('p', 's')
  render(<PackageGuidePreview {...props} />)
  await screen.findByText('Study')
  fireEvent.click(button('introduction.md'))
  const before = layout()
  const scope = workbenchPreviewGuardScope('p', packagePreviewId(group.index, note))!
  const stay = vi.fn(() => false)
  const unregister = previewLeaveGuards.register(scope, stay)
  try {
    fireEvent.click(button('data.csv'))
    expect(stay).toHaveBeenCalledOnce()
    expect(layout()).toBe(before)
    expect(usePreviewWorkbenchStore.getState().items).toHaveLength(2)
  } finally {
    unregister()
  }
})
