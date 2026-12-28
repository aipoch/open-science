// @vitest-environment jsdom
import { packagePreviewId } from '@/pages/workspace/preview-file-item'
import { useSessionStore } from '@/stores/session-store'
import type { ChatSession } from '@/stores/session-store-contract'
import { usePackageOperationStore } from '@/stores/package-operation-store'
import { forkSession } from '@/lib/session-fork'
import * as actions from '../workspace-session-actions'
import { PreviewToolContent } from './PreviewToolContent'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { PackageAttachmentGroup } from '../../../../../shared/package-attachment'
import { useNavigationStore } from '@/stores/navigation-store'
import {
  createProjectMarketplacePreviewItem,
  usePreviewWorkbenchStore
} from '@/stores/preview-workbench-store'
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
  openPackageAttachment,
  packageGuideId
} from '@/lib/package-attachments/package-attachment-actions'
import { PackageAttachmentContents } from '../PackageAttachmentBanner'
import { ImportedSessionControls } from '../ImportedSessionActions'
import { PackageGuidePreview } from './PackageGuidePreview'

vi.mock('@/lib/session-fork', () => ({ sessionForkAvailable: () => true, forkSession: vi.fn() }))
const source = (id: string): ChatSession => ({
  projectId: 'p',
  id,
  title: 'Import ' + id,
  cwd: '',
  status: 'idle',
  messages: [],
  createdAt: 1,
  updatedAt: 1,
  packageOrigin: {
    importId: id,
    sourceProjectId: 'src',
    sourceSessionId: id,
    importedAt: 1,
    manifestChecksum: 'a'.repeat(64)
  }
})
const guideItem = (sessionId: string) =>
  ({
    type: 'tool',
    toolKind: 'package-guide',
    id: packageGuideId('p', sessionId),
    sessionId,
    projectId: 'p',
    title: 'Session package guide'
  }) as const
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
  useSessionStore.setState({ sessions: [source('s'), source('b')], selectedSessionId: 'b' })
  vi.clearAllMocks()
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
  vi.useRealTimers()
  usePackageOperationStore.setState({ operation: null })
  localStorage.clear()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

it('uses inline actions only after confirming the active import has no attachment group', async () => {
  const pending = Promise.withResolvers<PackageAttachmentGroup[]>()
  list.mockReturnValueOnce(pending.promise)
  const view = render(<ImportedSessionControls session={source('b')} />)
  expect(screen.queryByRole('button')).toBeNull()
  await act(async () => pending.resolve([group]))
  fireEvent.click(button('Fork to continue'))
  expect(forkSession).toHaveBeenCalledExactlyOnceWith(source('b'))
  expect(screen.queryByText('Session package guide')).toBeNull()
  view.rerender(<ImportedSessionControls session={source('s')} />)
  expect(button('Session package guide')).toBeDefined()
  expect(screen.queryByText('Fork to continue')).toBeNull()
})

it('retries a failed legacy import in place without creating an empty guide', async () => {
  list.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce([])
  render(<ImportedSessionControls session={source('s')} />)
  fireEvent.click(await screen.findByRole('button', { name: 'Retry' }))
  await screen.findByRole('button', { name: 'Fork to continue' })
  expect(usePreviewWorkbenchStore.getState().items).toEqual([])
})

it('marks only a visible file as reading without exposing its pane', async () => {
  render(<PackageGuidePreview {...props} />)
  const file = await screen.findByRole('button', { name: 'data.csv' })
  const viewport = '[data-slot="scroll-area-viewport"]'
  expect(button('introduction.md').closest(viewport)).toBeNull()
  expect(file.closest(viewport)).not.toBeNull()
  fireEvent.click(file)
  expect(file.getAttribute('aria-current')).toBe('true')
  expect(file.getAttribute('aria-description')).toBe('256 B')
  expect(file.textContent).not.toMatch(/Center pane|Right pane/)
  fireEvent.click(button('introduction.md'))
  expect(file.hasAttribute('aria-current')).toBe(false)
})

it.each([
  ['new', 'conversation'],
  ['existing', 'preview'],
  ['collapsed', 'preview'],
  ['reopened', 'conversation'],
  ['moved guide', 'conversation'],
  ['moved introduction', 'conversation'],
  ['dirty editor', 'blocked']
] as const)('routes a shared attachment with a %s target', (state, destination) => {
  openPackageGuide('p', 's')
  const guide = layout().preview.active!
  const id = packagePreviewId(group.index, data)
  const csv = previewTab(id)
  const intro = previewTab(packagePreviewId(group.index, note))
  const workbench = usePreviewWorkbenchStore.getState()
  const open = (): void => openPackageAttachment(group, data, 'conversation')
  openPackageAttachment(group, note, 'conversation')
  if (state === 'existing' || state === 'collapsed' || state === 'reopened') {
    open()
    workbench.activateItem(id, 'preview')
    openWorkspaceTab('p', guide, 'preview')
    if (state === 'collapsed') workbench.collapsePanel()
    if (state === 'reopened') {
      workbench.removeItem(id)
      useWorkspaceTabs.getState().update('p', (tabs) => removeWorkspaceTab(tabs, csv))
    }
  }
  if (state === 'moved guide') openWorkspaceTab('p', guide, 'conversation')
  if (state === 'moved introduction') openWorkspaceTab('p', intro, 'preview')
  const before = layout()
  const stay = vi.fn(() => false)
  const unregister =
    state === 'dirty editor'
      ? previewLeaveGuards.register(
          workbenchPreviewGuardScope('p', packagePreviewId(group.index, note))!,
          stay
        )
      : undefined
  try {
    open()
    if (destination === 'blocked') {
      expect(stay).toHaveBeenCalledOnce()
      expect(layout()).toBe(before)
      expect(usePreviewWorkbenchStore.getState().items).toHaveLength(2)
      return
    }
    expect(layout()[destination].active).toBe(csv)
    expect(
      [...layout().preview.tabs, ...layout().conversation.tabs].filter((key) => key === csv)
    ).toHaveLength(1)
    if (destination === 'preview') {
      expect(layout().preview.tabs).toEqual(before.preview.tabs)
      expect(usePreviewWorkbenchStore.getState().panelState).toBe('open')
    }
    const peer = destination === 'preview' ? 'conversation' : 'preview'
    expect(layout()[peer]).toBe(before[peer])
  } finally {
    unregister?.()
  }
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

it('activates an already moved Resource center in place and updates the requested detail', async () => {
  openPackageGuide('p', 's')
  openWorkspaceTab('p', layout().preview.active!, 'conversation')
  const market = createProjectMarketplacePreviewItem()
  usePreviewWorkbenchStore.getState().upsertAndActivateItem(market, undefined, 'preview')
  usePreviewWorkbenchStore.getState().collapsePanel()
  const center = layout().conversation
  render(<PackageGuidePreview {...props} />)
  fireEvent.click(await screen.findByRole('button', { name: 'PubMed' }))
  await waitFor(() => expect(usePreviewWorkbenchStore.getState().panelState).toBe('open'))
  expect(layout().conversation).toBe(center)
  expect(layout().preview.active).toBe(previewTab(market.id))
  expect(
    usePreviewWorkbenchStore.getState().items.find((item) => item.id === market.id)
  ).toMatchObject({ resourceDetailRequest: { resource: 'connectors', view: { id: 'pubmed' } } })
})

it('cancels discussion when hidden and lets the same guide start again', async () => {
  const load = vi.spyOn(actions, 'loadSessionDiscussionContext')
  const draft = vi.spyOn(actions, 'openDiscussionDraft').mockReturnValue(true)
  const pending =
    Promise.withResolvers<Awaited<ReturnType<typeof actions.loadSessionDiscussionContext>>>()
  const capture = { sourceSessionId: 's' } as NonNullable<Awaited<typeof pending.promise>>
  load.mockReturnValueOnce(pending.promise).mockResolvedValue(capture)
  const tab = guideItem('s')
  const view = render(<PreviewToolContent item={tab} />)
  await screen.findByRole('button', { name: 'data.csv' })
  fireEvent.click(button('Measurements'))
  fireEvent.click(button('Discuss'))
  view.rerender(<PreviewToolContent item={tab} isActive={false} />)
  await act(async () => pending.resolve(capture))
  expect(draft).not.toHaveBeenCalled()
  view.rerender(<PreviewToolContent item={tab} />)
  expect(button('Measurements').getAttribute('aria-expanded')).toBe('false')
  await act(async () => button('Discuss').click())
  expect(load).toHaveBeenLastCalledWith('p', 's', expect.any(AbortSignal))
  expect(draft).toHaveBeenCalledExactlyOnceWith(capture)
})

it('pauses idle film lookups while hidden and resumes for the same source', async () => {
  vi.useFakeTimers()
  const status = vi.fn(async () => ({}))
  vi.stubGlobal('api', { packageAttachments: { list }, researchVideo: { status, start: vi.fn() } })
  const tab = guideItem('s')
  const view = render(<PreviewToolContent item={tab} />)
  await act(async () => {
    await vi.advanceTimersByTimeAsync(0)
  })
  expect(status).toHaveBeenCalledTimes(3)
  view.rerender(<PreviewToolContent item={tab} isActive={false} />)
  status.mockClear()
  await act(async () => {
    await vi.advanceTimersByTimeAsync(60_000)
  })
  expect(status).not.toHaveBeenCalled()
  view.rerender(<PreviewToolContent item={tab} />)
  await act(async () => {
    await vi.advanceTimersByTimeAsync(0)
  })
  expect(status).toHaveBeenCalledTimes(3)
})

it.each(['center', 'navigate', 'hidden', 'closed', 'later click', 'moved resource center'])(
  'ignores a late specialist after %s',
  async (change) => {
    const pending = Promise.withResolvers<void>()
    vi.spyOn(useSpecialistStore.getState(), 'load').mockReturnValue(pending.promise)
    useSpecialistStore.setState({
      items: [{ id: 'missing', kind: 'builtin' }] as ReturnType<
        typeof useSpecialistStore.getState
      >['items']
    })
    openPackageGuide('p', 's')
    const market = createProjectMarketplacePreviewItem()
    if (change === 'moved resource center')
      usePreviewWorkbenchStore.getState().upsertAndActivateItem(market, undefined, 'conversation')
    const view = render(<PackageGuidePreview {...props} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Missing specialist' }))
    act(() => {
      if (change === 'moved resource center')
        openWorkspaceTab('p', previewTab(market.id), 'preview')
      if (change === 'center') openWorkspaceTab('p', previewTab('other'), 'conversation')
      if (change === 'navigate')
        useNavigationStore.setState((s) => ({
          explicitNavigationRevision: s.explicitNavigationRevision + 1
        }))
      if (change === 'hidden') view.rerender(<PackageGuidePreview {...props} isActive={false} />)
      if (change === 'closed') view.unmount()
      if (change === 'later click') button('data.csv').click()
    })
    const before = layout()
    const items = usePreviewWorkbenchStore.getState().items
    await act(async () => pending.resolve())
    expect(layout()).toBe(before)
    expect(usePreviewWorkbenchStore.getState().items).toBe(items)
  }
)

it('binds fork, replay and operation locks to the guide rather than the selected Session', async () => {
  const tab = guideItem('s')
  const view = render(<PreviewToolContent item={tab} />)
  await screen.findByText('Import s')
  fireEvent.click(button('Fork to continue'))
  expect(forkSession).toHaveBeenCalledExactlyOnceWith(source('s'))
  fireEvent.click(button('View replay'))
  fireEvent.click(button('View replay'))
  expect(usePreviewWorkbenchStore.getState().items).toMatchObject([
    { toolKind: 'replay', replaySourceProjectId: 'p', replaySourceSessionId: 's' }
  ])
  for (const kind of ['fork', 'export'] as const) {
    view.rerender(<PreviewToolContent item={tab} />)
    act(() =>
      usePackageOperationStore.setState({
        operation: {
          id: 'lock',
          state: 'running',
          kind,
          progress: { phase: 'copying' },
          session: { projectId: 'p', sessionId: 's' }
        }
      })
    )
    expect(screen.getByRole('status').textContent).toContain('Temporarily read-only')
    expect(screen.queryByRole('button', { name: 'Fork to continue' })).toBeNull()
    view.rerender(<PreviewToolContent item={guideItem('b')} />)
    fireEvent.click(button('Fork to continue'))
    expect(forkSession).toHaveBeenLastCalledWith(source('b'))
  }
})

it('opens a saved replay film for the guide source without regenerating it', async () => {
  window.api.researchVideo = {
    status: vi.fn(async (scope: { mode?: string }) =>
      scope.mode === 'operation-replay'
        ? {
            result: {
              id: 'film-1',
              title: 'Imported film',
              playerPath: '/imported/player.html',
              sourcePath: '/imported/sources.zip',
              duration: 12
            }
          }
        : {}
    ),
    start: vi.fn()
  } as unknown as typeof window.api.researchVideo

  render(<PreviewToolContent item={guideItem('s')} />)
  fireEvent.click(await screen.findByRole('button', { name: 'View research film' }))
  expect(window.api.researchVideo.status).toHaveBeenCalledWith(
    expect.objectContaining({ projectId: 'p', sessionId: 's', mode: 'operation-replay' })
  )
  expect(screen.getByRole('dialog').textContent).toContain('Generate again')
  fireEvent.click(button('Play research film'))
  await waitFor(() =>
    expect(usePreviewWorkbenchStore.getState().items).toContainEqual(
      expect.objectContaining({
        id: 'research-video-film-1-player',
        path: '/imported/player.html',
        title: 'Imported film'
      })
    )
  )
  expect(window.api.researchVideo.start).not.toHaveBeenCalled()
})

it('keeps an unavailable warning on the matching row, even for identical names, and retries', async () => {
  const first = { kind: 'specialist' as const, id: 'one', name: 'Same name' }
  list.mockResolvedValue([
    { ...group, index: { ...group.index, resourceReferences: [first, { ...first, id: 'two' }] } }
  ])
  const load = vi
    .spyOn(useSpecialistStore.getState(), 'load')
    .mockRejectedValueOnce(new Error())
    .mockResolvedValue(undefined)
  render(<PackageGuidePreview {...props} />)
  const rows = await screen.findAllByRole('button', { name: first.name })
  fireEvent.click(rows[1])
  expect((await screen.findByText('Unavailable')).closest('li')).toBe(rows[1].closest('li'))
  useSpecialistStore.setState({
    items: [{ id: 'two', kind: 'builtin' }] as ReturnType<
      typeof useSpecialistStore.getState
    >['items']
  })
  await act(async () => button('Retry').click())
  expect(load).toHaveBeenCalledTimes(2)
  expect(screen.queryByText('Unavailable')).toBeNull()
  expect(usePreviewWorkbenchStore.getState().items).toMatchObject([
    { resourceDetailRequest: { specialistId: 'two' } }
  ])
})

it('groups 1,000 files into 50 folders once per index', () => {
  let reads = 0
  const categories = Array.from({ length: 50 }, (_, i) => ({
    id: 'cat_' + i,
    name: 'Folder ' + i,
    createdAt: note.addedAt
  }))
  const files = Array.from({ length: 1000 }, (_, i) => ({
    ...data,
    id: 'att_' + i,
    get categoryId() {
      reads++
      return categories[i % categories.length].id
    }
  }))
  const index = { ...group.index, categories, files, resourceReferences: [] }
  const renderFile = vi.fn((file: PackageAttachmentGroup['index']['files'][number]) => (
    <li key={file.id}>{file.id}</li>
  ))
  const guide = { renderFile, renderReference: () => <li /> }
  const view = render(<PackageAttachmentContents index={index} guide={guide} />)
  expect(renderFile).toHaveBeenCalledTimes(files.length)
  expect(reads).toBe(files.length)
  view.rerender(<PackageAttachmentContents index={index} guide={{ ...guide }} />)
  expect(reads).toBe(files.length)
})
