// @vitest-environment jsdom
import { useState, type ComponentProps } from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { literatureItemInputSchema } from '@aipoch/literature-library/item'
import type { LiteratureItemInput } from '@aipoch/literature-library/item'
import type {
  LiteratureItemView,
  LiteratureRecordImportEntry,
  LiteratureRecordImportRequest,
  LiteratureRecordImportResult
} from '@aipoch/literature-library/contracts'
import type { LiteratureCatalogSearchPage } from '../../../../../shared/literature'
import type { LiteratureSourceSearchResult } from '../../../../../shared/literature-source-search'
import { ApplicationCommandError } from '../../../../../shared/application-command-contract'
import {
  LiteratureSourceSearchDialog,
  type SourceSearchDestination
} from './LiteratureSourceSearchDialog'
import { DropdownMenuContent } from '@/components/ui/dropdown-menu'

const { observeMenuPadding } = vi.hoisted(() => ({ observeMenuPadding: vi.fn() }))
vi.mock('@/components/ui/dropdown-menu', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/components/ui/dropdown-menu')>()
  return {
    ...original,
    DropdownMenuContent: (props: ComponentProps<typeof DropdownMenuContent>) => {
      observeMenuPadding(props.collisionPadding)
      return <original.DropdownMenuContent {...props} />
    }
  }
})

const { api } = vi.hoisted(() => ({
  api: {
    literature: {
      searchSource: vi.fn(),
      search: vi.fn(),
      importRecords: vi.fn(),
      cancelRelated: vi.fn(),
      transact: vi.fn()
    }
  }
}))
vi.mock('../renderer-host', () => ({ useLiteratureHost: () => ({ api }) }))
const onClose = vi.fn(),
  onImported = vi.fn(),
  onDestinationChange = vi.fn()
const item = (pmid: string): LiteratureItemInput =>
  literatureItemInputSchema.parse({
    itemType: 'journalArticle',
    title: `Paper ${pmid}`,
    abstract: `Abstract for ${pmid}`,
    issuedYear: 2025,
    containerTitle: 'Journal',
    identifiers: [{ scheme: 'pmid', value: pmid, isPrimary: true }]
  })
const page = (
  items = [item('1')],
  overrides: Partial<LiteratureSourceSearchResult> = {}
): LiteratureSourceSearchResult => ({
  source: 'pubmed',
  query: 'gene',
  total: items.length,
  searchableTotal: items.length,
  offset: 0,
  nextOffset: null,
  items,
  omittedPmids: [],
  ...overrides
})
const preview = (
  items: LiteratureItemInput[],
  statuses: LiteratureRecordImportEntry['status'][] = []
): LiteratureRecordImportResult => ({
  format: 'items',
  items,
  entries: items.map((item, index) => ({
    index,
    title: item.title,
    status: statuses[index] ?? 'ready',
    warnings: [],
    item
  })),
  errors: [],
  scannedEntries: items.length,
  truncated: false
})
const deferred = <T,>(): PromiseWithResolvers<T> => Promise.withResolvers<T>()
const existingPreview = (
  items: LiteratureItemInput[],
  statuses: LiteratureRecordImportEntry['status'][] = items.map(() => 'existing')
): LiteratureRecordImportResult => {
  const result = preview(items, statuses)
  result.entries.forEach((entry, index) => {
    entry.existingItemId = `existing-${index + 1}`
  })
  return result
}
const existingView = (id: string, collectionIds: string[] = []): LiteratureItemView => ({
  id,
  item: item(id),
  attachments: [],
  projectIds: [],
  collectionIds,
  metadataRevision: 1,
  createdAt: 1,
  updatedAt: 1
})
const open = (
  destination: SourceSearchDestination = {
    name: 'Captured collection',
    collectionId: 'collection-1'
  },
  destinations: SourceSearchDestination[] = [destination]
): ReturnType<typeof render> => {
  const Harness = (): React.JSX.Element => {
    const [currentDestination, setDestination] = useState(destination)
    return (
      <LiteratureSourceSearchDialog
        destination={currentDestination}
        destinations={destinations}
        onDestinationChange={(target) => {
          onDestinationChange(target)
          setDestination(target)
        }}
        onClose={onClose}
        onImported={onImported}
      />
    )
  }
  return render(<Harness />)
}
const enter = (value = 'gene'): void => {
  fireEvent.change(screen.getByLabelText('Search query'), { target: { value } })
}
const search = async (): Promise<void> => {
  enter()
  fireEvent.click(screen.getByRole('button', { name: 'Search' }))
  await screen.findByRole('checkbox', { name: 'Paper 1' })
}
const select = (pmid = '1'): void => {
  fireEvent.click(screen.getByRole('checkbox', { name: `Paper ${pmid}` }))
}
if (!Element.prototype.scrollIntoView) Element.prototype.scrollIntoView = (): void => undefined
const changePageSize = async (size: '20' | '50'): Promise<void> => {
  fireEvent.keyDown(screen.getByRole('combobox', { name: 'Results per page' }), {
    key: 'ArrowDown'
  })
  fireEvent.click(await screen.findByRole('option', { name: size }))
}
const commit = (): void => {
  fireEvent.click(screen.getByRole('button', { name: /^Import (?:\d+ )?references?$/u }))
}
beforeEach(() => {
  vi.resetAllMocks()
  api.literature.searchSource.mockResolvedValue(page())
  api.literature.search.mockResolvedValue({ entries: [], totalCount: 0 })
  api.literature.cancelRelated.mockResolvedValue(undefined)
  api.literature.transact.mockResolvedValue({})
  api.literature.importRecords.mockImplementation(
    async (request: LiteratureRecordImportRequest) => ({
      ...preview('items' in request ? request.items : []),
      ...(request.mode === 'commit'
        ? { imported: { itemIds: ['saved-1'], createdCount: 1, reusedCount: 0 } }
        : {})
    })
  )
})
afterEach(cleanup)

it('tracks the active title bar height across desktop fullscreen and Web surfaces', async () => {
  const root = document.documentElement
  const originalStyle = root.getAttribute('style')
  const originalTitlebar = root.getAttribute('data-windows-titlebar')
  const expectPadding = async (top: number): Promise<void> => {
    await waitFor(() =>
      expect(observeMenuPadding).toHaveBeenLastCalledWith({ top, right: 8, bottom: 8, left: 8 })
    )
  }
  try {
    // Web surfaces have no desktop title bar, even when their host runs on Windows.
    root.removeAttribute('data-windows-titlebar')
    root.style.setProperty('--windows-titlebar-height', '0px')
    const view = open({ name: 'Library' }, [
      { name: 'Library' },
      { name: 'Project', projectId: 'p' }
    ])
    await expectPadding(8)

    await act(async () => {
      root.style.setProperty('--windows-titlebar-height', '36px')
      root.setAttribute('data-windows-titlebar', '')
    })
    await expectPadding(44)

    await act(async () => {
      root.style.setProperty('--windows-titlebar-height', '0px')
      root.setAttribute('data-windows-titlebar', 'fullscreen')
    })
    await expectPadding(8)

    await act(async () => {
      root.style.setProperty('--windows-titlebar-height', '36px')
      root.setAttribute('data-windows-titlebar', '')
    })
    await expectPadding(44)
    view.unmount()
    observeMenuPadding.mockClear()
    await act(async () => root.removeAttribute('data-windows-titlebar'))
    expect(observeMenuPadding).not.toHaveBeenCalled()
  } finally {
    if (originalStyle === null) root.removeAttribute('style')
    else root.setAttribute('style', originalStyle)
    if (originalTitlebar === null) root.removeAttribute('data-windows-titlebar')
    else root.setAttribute('data-windows-titlebar', originalTitlebar)
  }
})

it('checks existing references in one batch and never offers a write for members, Trash or conflicts', async () => {
  const items = [item('1'), item('2'), item('3')]
  const checked = existingPreview(items, ['existing', 'existing', 'conflict'])
  checked.entries[1].existingItemInTrash = true
  api.literature.searchSource.mockResolvedValue(page(items))
  api.literature.importRecords.mockResolvedValueOnce(checked)
  api.literature.search.mockResolvedValue({
    entries: [existingView('existing-1', ['collection-1'])],
    totalCount: 1
  })
  const collection = { name: 'Captured collection', collectionId: 'collection-1' }
  const all = { name: 'All references' }
  const project = { name: 'Project', projectId: 'project-1' }
  open(collection, [collection, all, project])
  await search()
  await screen.findByText('Already in this collection')
  expect(api.literature.search).toHaveBeenCalledExactlyOnceWith({
    scope: 'library',
    itemIds: ['existing-1'],
    limit: 1
  })
  expect(screen.queryByRole('button', { name: 'Add to this collection' })).toBeNull()
  fireEvent.click(screen.getByText('Paper 1'))
  commit()
  expect(api.literature.transact).not.toHaveBeenCalled()
  for (const target of [project, all]) {
    fireEvent.keyDown(screen.getByRole('button', { name: /^Import to:/u }), { key: 'ArrowDown' })
    fireEvent.click(
      await screen.findByRole('menuitemradio', { name: target === all ? 'Library' : target.name })
    )
    expect(screen.getByText('Already in library')).not.toBeNull()
    expect(screen.queryByText('Already in this collection')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Add to this collection' })).toBeNull()
  }
  expect(api.literature.transact).not.toHaveBeenCalled()
})

it.each([
  { initial: { name: 'All references' }, settled: false },
  { initial: { name: 'Project', projectId: 'project-1' }, settled: true }
])(
  'checks membership only for a collection and refreshes after leaving it ($initial.name, settled=$settled)',
  async ({ initial, settled }) => {
    const collection = { name: 'Collection', collectionId: 'collection-1' }
    const old = deferred<LiteratureCatalogSearchPage>()
    const fresh = deferred<LiteratureCatalogSearchPage>()
    api.literature.importRecords.mockResolvedValueOnce(existingPreview([item('1')]))
    api.literature.search.mockReturnValueOnce(old.promise).mockReturnValueOnce(fresh.promise)
    open(initial, [initial, collection])
    await search()
    expect(api.literature.search).not.toHaveBeenCalled()
    expect(screen.getByText('Already in library')).not.toBeNull()
    const abstract = screen.getByRole('button', { name: 'Abstract' })
    fireEvent.click(abstract)
    const chooseTarget = async (name: string): Promise<void> => {
      fireEvent.keyDown(screen.getByRole('button', { name: /^Import to:/u }), { key: 'ArrowDown' })
      fireEvent.click(await screen.findByRole('menuitemradio', { name }))
    }
    const oldResult = {
      entries: [existingView('existing-1', ['collection-1'])],
      totalCount: 1
    }
    await chooseTarget(collection.name)
    expect(api.literature.search).toHaveBeenCalledOnce()
    if (settled) {
      await act(async () => old.resolve(oldResult))
      await screen.findByText('Already in this collection')
    }
    await chooseTarget('projectId' in initial ? initial.name : 'Library')
    if (!settled) await act(async () => old.resolve(oldResult))
    expect(screen.getByText('Already in library')).not.toBeNull()
    expect(screen.queryByText('Already in this collection')).toBeNull()
    expect(api.literature.search).toHaveBeenCalledOnce()
    await chooseTarget(collection.name)
    expect(api.literature.search).toHaveBeenCalledTimes(2)
    expect(screen.queryByText('Already in this collection')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Add to this collection' })).toBeNull()
    await act(async () => fresh.resolve({ entries: [existingView('existing-1')], totalCount: 1 }))
    await screen.findByRole('button', { name: 'Add to this collection' })
    expect(abstract.getAttribute('aria-expanded')).toBe('true')
    expect(api.literature.searchSource).toHaveBeenCalledOnce()
  }
)

it('shows identifiers directly when a result has no abstract', async () => {
  api.literature.searchSource.mockResolvedValueOnce(
    page([{ ...item('1'), abstract: '   ' }, item('2')])
  )
  open({ name: 'All references' })
  await search()
  expect(screen.getByText('No abstract available. · PMID: 1')).toBeTruthy()
  const abstract = screen.getByRole('button', { name: 'Abstract' })
  fireEvent.click(abstract)
  expect(abstract.getAttribute('aria-expanded')).toBe('true')
  expect(screen.getByText('Abstract for 2').closest('[hidden]')).toBeNull()
})

it('adds only the existing relation once and keeps the query, selection and expanded abstract', async () => {
  const items = [item('1'), item('2')]
  api.literature.searchSource.mockResolvedValue(
    page(items, { total: 21, searchableTotal: 21, nextOffset: 20 })
  )
  api.literature.importRecords.mockResolvedValueOnce(existingPreview(items, ['ready', 'existing']))
  api.literature.search.mockResolvedValue({ entries: [existingView('existing-2')], totalCount: 1 })
  const write = deferred<unknown>()
  api.literature.transact.mockReturnValueOnce(write.promise)
  open()
  await search()
  select()
  const abstract = screen.getAllByRole('button', { name: 'Abstract' })[1]
  fireEvent.click(abstract)
  const add = await screen.findByRole('button', { name: 'Add to this collection' })
  add.focus()
  fireEvent.click(add)
  fireEvent.click(add)
  expect(api.literature.transact).toHaveBeenCalledExactlyOnceWith({
    kind: 'set-collection-item',
    collectionId: 'collection-1',
    itemId: 'existing-2',
    included: true
  })
  expect(add.getAttribute('aria-busy')).toBe('true')
  expect(screen.getByText('Close', { selector: 'button' })).toMatchObject({ disabled: true })
  expect(screen.getAllByRole('button', { name: 'Close' })).toHaveLength(2)
  expect(screen.getByRole('button', { name: 'Next page' })).toMatchObject({ disabled: true })
  expect(screen.getByLabelText('Search query').matches(':disabled')).toBe(true)
  expect(screen.getByRole('button', { name: 'Import 1 reference' })).toMatchObject({
    disabled: true
  })
  fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' })
  fireEvent.click(screen.getByRole('button', { name: 'Next page' }))
  commit()
  expect(onClose).not.toHaveBeenCalled()
  await act(async () => write.resolve({}))
  await screen.findByText('Already in this collection')
  expect(screen.getByLabelText('Search query')).toMatchObject({ value: 'gene' })
  expect(screen.getByRole('checkbox', { name: 'Paper 1' })).toMatchObject({ checked: true })
  expect(abstract.getAttribute('aria-expanded')).toBe('true')
  expect(document.activeElement).toBe(abstract)
  expect(screen.getByRole('button', { name: 'Import 1 reference' })).not.toBeNull()
  expect(screen.queryByRole('button', { name: 'Cancel' })).toBeNull()
  expect(screen.getByText('Close', { selector: 'button' })).toMatchObject({ disabled: false })
  expect(screen.getByRole('button', { name: 'Next page' })).toMatchObject({ disabled: false })
  expect(api.literature.searchSource).toHaveBeenCalledOnce()
  expect(api.literature.importRecords).toHaveBeenCalledOnce()
  expect(onImported).not.toHaveBeenCalled()
  expect(onClose).not.toHaveBeenCalled()
  fireEvent.click(screen.getByText('Close', { selector: 'button' }))
  expect(onClose).toHaveBeenCalledExactlyOnceWith(true)
})

it('locks the target during a membership write and allows switching after failure or success', async () => {
  api.literature.importRecords.mockResolvedValueOnce(existingPreview([item('1')]))
  api.literature.search.mockResolvedValue({ entries: [existingView('existing-1')], totalCount: 1 })
  api.literature.transact.mockRejectedValueOnce(new Error('failed'))
  const first = { name: 'First', collectionId: 'collection-1' }
  const second = { name: 'Second', collectionId: 'collection-2' }
  open(first, [first, second])
  await search()
  const add = await screen.findByRole('button', { name: 'Add to this collection' })
  add.focus()
  fireEvent.click(add)
  await screen.findByText('Collection link could not be updated.')
  expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Retry' }))
  expect(screen.queryByText('Already in this collection')).toBeNull()
  const target = screen.getByRole('button', { name: 'Import to: First' })
  expect(target).toMatchObject({ disabled: false })
  expect(screen.getByText('Close', { selector: 'button' })).toMatchObject({ disabled: false })
  const retry = deferred<unknown>()
  api.literature.transact.mockReturnValueOnce(retry.promise)
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
  expect(target).toMatchObject({ disabled: true })
  await act(async () => retry.resolve({}))
  await screen.findByText('Already in this collection')
  expect(target).toMatchObject({ disabled: false })
  fireEvent.keyDown(target, { key: 'ArrowDown' })
  fireEvent.click(await screen.findByRole('menuitemradio', { name: 'Second' }))
  expect(screen.queryByText('Already in this collection')).toBeNull()
  expect(screen.getByRole('button', { name: 'Add to this collection' })).toMatchObject({
    disabled: false
  })
  expect(screen.queryByText('Collection link could not be updated.')).toBeNull()
  expect(api.literature.transact.mock.calls.map(([request]) => request.collectionId)).toEqual([
    'collection-1',
    'collection-1'
  ])
  fireEvent.keyDown(screen.getByRole('button', { name: 'Import to: Second' }), { key: 'ArrowDown' })
  fireEvent.click(await screen.findByRole('menuitemradio', { name: 'First' }))
  await screen.findByText('Already in this collection')
  expect(screen.queryByRole('button', { name: 'Add to this collection' })).toBeNull()
  expect(api.literature.search).toHaveBeenCalledOnce()
})

it('follows bounded catalog pages before enabling actions and retries a failed membership check in place', async () => {
  const items = [item('1'), item('2')]
  api.literature.searchSource.mockResolvedValue(page(items))
  api.literature.importRecords.mockResolvedValueOnce(existingPreview(items))
  api.literature.search
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce({
      entries: [existingView('existing-1', ['collection-1'])],
      totalCount: 2,
      nextOffset: 1
    })
    .mockResolvedValueOnce({ entries: [existingView('existing-2')], totalCount: 2 })
  open()
  await search()
  await screen.findByText('Collection membership could not be checked. Please try again.')
  expect(screen.queryByRole('button', { name: 'Add to this collection' })).toBeNull()
  const abstract = screen.getAllByRole('button', { name: 'Abstract' })[0]
  fireEvent.click(abstract)
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
  await screen.findByRole('button', { name: 'Add to this collection' })
  expect(screen.getByText('Already in this collection')).not.toBeNull()
  expect(api.literature.search).toHaveBeenLastCalledWith({
    scope: 'library',
    itemIds: ['existing-1', 'existing-2'],
    limit: 2,
    offset: 1
  })
  expect(abstract.getAttribute('aria-expanded')).toBe('true')
  expect(api.literature.searchSource).toHaveBeenCalledOnce()
})

it('ignores a membership response for a previous search page', async () => {
  const old = deferred<LiteratureCatalogSearchPage>()
  api.literature.searchSource
    .mockResolvedValueOnce(page([item('1')], { total: 21, searchableTotal: 21, nextOffset: 20 }))
    .mockResolvedValueOnce(page([item('2')], { total: 21, searchableTotal: 21, offset: 20 }))
  api.literature.importRecords
    .mockResolvedValueOnce(existingPreview([item('1')]))
    .mockResolvedValueOnce(existingPreview([item('2')]))
  api.literature.search.mockReturnValueOnce(old.promise).mockResolvedValueOnce({
    entries: [existingView('existing-1')],
    totalCount: 1
  })
  open()
  await search()
  fireEvent.click(screen.getByRole('button', { name: 'Next page' }))
  await screen.findByRole('checkbox', { name: 'Paper 2' })
  await screen.findByRole('button', { name: 'Add to this collection' })
  await act(async () =>
    old.resolve({
      entries: [existingView('existing-1', ['collection-1'])],
      totalCount: 1
    })
  )
  expect(screen.queryByText('Already in this collection')).toBeNull()
  expect(screen.getByRole('button', { name: 'Add to this collection' })).not.toBeNull()
})

it('keeps search and selection in one dialog and imports only selected new references to the captured target', async () => {
  const items = [item('1'), item('2'), item('3')]
  items[0].creators = [
    { nameMode: 'person', creatorType: 'author', givenName: 'Ada', familyName: 'Lovelace' },
    { nameMode: 'organization', creatorType: 'author', literalName: 'Study Group' }
  ]
  items[0].typeFields.journalAbbreviation = 'J Sci'
  api.literature.searchSource.mockResolvedValue(page(items))
  api.literature.importRecords.mockResolvedValueOnce(
    preview(items, ['ready', 'existing', 'conflict'])
  )
  open()
  await waitFor(() => expect(document.activeElement).toBe(screen.getByLabelText('Search query')))
  expect(screen.getByText('Captured collection')).not.toBeNull()
  await search()
  expect(screen.getAllByRole('dialog')).toHaveLength(1)
  expect(screen.getByRole('checkbox', { name: 'Paper 2' }).hasAttribute('disabled')).toBe(true)
  expect(screen.getByRole('checkbox', { name: 'Paper 3' }).hasAttribute('disabled')).toBe(true)
  const statusId = screen
    .getByRole('checkbox', { name: 'Paper 2' })
    .getAttribute('aria-describedby')
  expect(document.getElementById(statusId!)?.textContent).toBe('Already in library')
  expect(screen.getByText('J Sci · 2025 · Lovelace et al.')).not.toBeNull()
  const identifier = screen.getByText('PMID: 1')
  const abstract = screen.getAllByRole('button', { name: 'Abstract' })[0]
  const panel = document.getElementById(abstract.getAttribute('aria-controls')!)
  expect(panel?.contains(identifier)).toBe(true)
  expect(panel?.hidden).toBe(true)
  expect(abstract.getAttribute('aria-expanded')).toBe('false')
  fireEvent.click(abstract)
  expect(abstract.getAttribute('aria-expanded')).toBe('true')
  expect(panel?.hidden).toBe(false)
  expect(panel?.textContent).toContain('Journal · Journal')
  expect(panel?.textContent).toContain('Authors · Ada Lovelace, Study Group')
  expect(screen.getByLabelText('Database').closest('form')).toBe(
    screen.getByLabelText('Search query').closest('form')
  )
  expect(screen.getByText('Abstract for 1')).not.toBeNull()
  expect(
    api.literature.importRecords.mock.calls.every(([request]) => request.mode === 'preview')
  ).toBe(true)
  select()
  commit()
  await waitFor(() =>
    expect(onImported).toHaveBeenCalledExactlyOnceWith({
      itemIds: ['saved-1'],
      createdCount: 1,
      reusedCount: 0
    })
  )
  expect(api.literature.importRecords).toHaveBeenLastCalledWith({
    mode: 'commit',
    onTrashedMatch: 'reject',
    items: [items[0]],
    collectionId: 'collection-1'
  })
  expect(api.literature.transact).not.toHaveBeenCalled()
})

it('selects through the title label without coupling the abstract or metadata to selection', async () => {
  const items = [item('1'), item('2')]
  api.literature.searchSource.mockResolvedValue(page(items))
  api.literature.importRecords.mockResolvedValueOnce(preview(items, ['ready', 'existing']))
  open()
  await search()
  const checkbox = screen.getByRole('checkbox', { name: 'Paper 1' }) as HTMLInputElement
  const title = screen.getByText('Paper 1')
  expect(title.closest('label')?.control).toBe(checkbox)
  fireEvent.click(title)
  expect(checkbox.checked).toBe(true)
  const abstract = screen.getAllByRole('button', { name: 'Abstract' })[0]
  expect(abstract.closest('label')).toBeNull()
  fireEvent.click(abstract)
  expect(abstract.getAttribute('aria-expanded')).toBe('true')
  expect(checkbox.checked).toBe(true)
  fireEvent.click(title)
  expect(checkbox.checked).toBe(false)
  expect(abstract.getAttribute('aria-expanded')).toBe('true')
  fireEvent.click(abstract)
  expect(abstract.getAttribute('aria-expanded')).toBe('false')
  expect(checkbox.checked).toBe(false)
  fireEvent.click(screen.getAllByText('Journal · 2025')[0])
  expect(checkbox.checked).toBe(false)
  fireEvent.click(screen.getByText('Paper 2'))
  expect(screen.getByRole('checkbox', { name: 'Paper 2' })).toMatchObject({
    disabled: true,
    checked: false
  })
})

it('returns focus to the query when the pending search button loses focus', async () => {
  const pending = deferred<LiteratureSourceSearchResult>()
  api.literature.searchSource.mockReturnValueOnce(pending.promise)
  open()
  enter()
  const button = screen.getByRole('button', { name: 'Search' })
  button.focus()
  fireEvent.click(button)
  expect(button).toMatchObject({ disabled: true })
  // Model the browser focus trap while the request is pending.
  screen.getByRole('dialog').focus()
  await act(async () => pending.resolve(page()))
  await screen.findByRole('heading', { name: '1 matching reference' })
  expect(document.activeElement).toBe(screen.getByLabelText('Search query'))
})

it('keeps focus in a destination menu opened while search results are pending', async () => {
  const pending = deferred<LiteratureSourceSearchResult>()
  api.literature.searchSource.mockReturnValueOnce(pending.promise)
  const all = { name: 'All references' }
  open(all, [all, { name: 'Project', projectId: 'project-1' }])
  enter()
  fireEvent.click(screen.getByRole('button', { name: 'Search' }))
  fireEvent.keyDown(screen.getByRole('button', { name: 'Import to: Library' }), {
    key: 'ArrowDown'
  })
  const project = await screen.findByRole('menuitemradio', { name: 'Project' })
  project.focus()
  await act(async () => pending.resolve(page()))
  expect(document.activeElement).toBe(project)
  fireEvent.click(project)
  expect(onDestinationChange).toHaveBeenCalledWith({ name: 'Project', projectId: 'project-1' })
})

it('switches between same-name project and collection targets without resetting the search or selection', async () => {
  const all = { name: 'All references' }
  const project = { name: 'Shared name', projectId: 'project-2' }
  const collection = { name: 'Shared name', collectionId: 'collection-2' }
  open(all, [all, project, collection])
  await search()
  select()
  const targetButton = (): HTMLElement => screen.getByRole('button', { name: /^Import to:/u })
  fireEvent.keyDown(targetButton(), { key: 'ArrowDown' })
  const projects = await screen.findByRole('group', { name: 'Projects' })
  fireEvent.click(within(projects).getByRole('menuitemradio', { name: 'Shared name' }))
  expect(onDestinationChange).toHaveBeenLastCalledWith(project)
  expect(screen.getByRole('checkbox', { name: 'Paper 1' })).toMatchObject({ checked: true })
  fireEvent.keyDown(targetButton(), { key: 'ArrowDown' })
  expect(
    within(await screen.findByRole('group', { name: 'Projects' }))
      .getByRole('menuitemradio')
      .getAttribute('aria-checked')
  ).toBe('true')
  const collections = screen.getByRole('group', { name: 'Collections' })
  expect(within(collections).getByRole('menuitemradio').getAttribute('aria-checked')).toBe('false')
  fireEvent.click(within(collections).getByRole('menuitemradio', { name: 'Shared name' }))
  expect(onDestinationChange).toHaveBeenLastCalledWith(collection)
  expect(screen.getByLabelText('Search query')).toMatchObject({ value: 'gene' })
  expect(screen.getByRole('checkbox', { name: 'Paper 1' })).toMatchObject({ checked: true })
  expect(api.literature.searchSource).toHaveBeenCalledOnce()
  commit()
  await waitFor(() => expect(onImported).toHaveBeenCalledOnce())
  expect(api.literature.importRecords).toHaveBeenLastCalledWith({
    mode: 'commit',
    items: [item('1')],
    onTrashedMatch: 'reject',
    collectionId: 'collection-2'
  })
  expect(api.literature.transact).not.toHaveBeenCalled()
})

it('invalidates stale requests when editing the query and ignores a late response', async () => {
  const old = deferred<LiteratureSourceSearchResult>()
  api.literature.searchSource
    .mockReturnValueOnce(old.promise)
    .mockResolvedValueOnce(page([item('2')], { query: 'new' }))
  open()
  enter('old')
  fireEvent.click(screen.getByRole('button', { name: 'Search' }))
  const requestId = api.literature.searchSource.mock.calls[0][0].requestId
  enter('new')
  expect(api.literature.cancelRelated).toHaveBeenCalledWith({ requestId })
  fireEvent.click(screen.getByRole('button', { name: 'Search' }))
  await screen.findByRole('checkbox', { name: 'Paper 2' })
  await act(async () => old.resolve(page()))
  expect(screen.queryByRole('checkbox', { name: 'Paper 1' })).toBeNull()
  expect(api.literature.importRecords).toHaveBeenCalledTimes(1)
})

it('discards late library previews after a query change', async () => {
  const pending = deferred<ReturnType<typeof preview>>()
  api.literature.importRecords.mockReturnValueOnce(pending.promise)
  open()
  enter()
  fireEvent.click(screen.getByRole('button', { name: 'Search' }))
  await waitFor(() => expect(api.literature.importRecords).toHaveBeenCalledOnce())
  enter('different')
  await act(async () => pending.resolve(preview([item('1')])))
  expect(screen.queryByRole('checkbox', { name: 'Paper 1' })).toBeNull()
  expect(
    screen.getByRole('button', { name: /^Import (?:\d+ )?references?$/u }).hasAttribute('disabled')
  ).toBe(true)
})

it('keeps a replacement search busy when an invalidated library preview rejects', async () => {
  const oldPreview = deferred<LiteratureRecordImportResult>()
  const replacement = deferred<LiteratureSourceSearchResult>()
  api.literature.importRecords.mockReturnValueOnce(oldPreview.promise)
  api.literature.searchSource.mockResolvedValueOnce(page()).mockReturnValueOnce(replacement.promise)
  open()
  enter()
  fireEvent.click(screen.getByRole('button', { name: 'Search' }))
  await waitFor(() => expect(api.literature.importRecords).toHaveBeenCalledOnce())
  const oldRequestId = api.literature.searchSource.mock.calls[0][0].requestId
  enter('different')
  fireEvent.click(screen.getByRole('button', { name: 'Search' }))
  expect(api.literature.cancelRelated).toHaveBeenCalledWith({ requestId: oldRequestId })
  await act(async () => oldPreview.reject(new Error('late preview failure')))
  expect(screen.getByRole('button', { name: 'Searching…' })).toMatchObject({ disabled: true })
  expect(screen.getByRole('status').textContent).toBe('Searching…')
  expect(
    screen.queryByText(
      'Search results could not be checked against your library. Please try again.'
    )
  ).toBeNull()
  await act(async () => replacement.resolve(page([item('2')], { query: 'different' })))
  await screen.findByRole('checkbox', { name: 'Paper 2' })
  expect(screen.queryByRole('checkbox', { name: 'Paper 1' })).toBeNull()
  expect(screen.getByRole('button', { name: 'Search' })).toMatchObject({ disabled: false })
})

it('returns to each visited offset after a short result page', async () => {
  api.literature.searchSource.mockImplementation(async ({ offset = 0 }) =>
    page([item(String(offset + 1))], {
      total: 48,
      searchableTotal: 48,
      offset,
      nextOffset: offset === 0 ? 20 : offset === 20 ? 28 : null
    })
  )
  open()
  await search()
  for (const [button, offset] of [
    ['Next page', 20],
    ['Next page', 28],
    ['Previous page', 20],
    ['Previous page', 0]
  ] as const) {
    fireEvent.click(screen.getByRole('button', { name: button }))
    expect(api.literature.searchSource).toHaveBeenLastCalledWith(
      expect.objectContaining({ offset })
    )
    await screen.findByRole('checkbox', { name: `Paper ${offset + 1}` })
  }
})

it.each([0, 18])(
  'shows an empty page after the total shrinks to %s and retains Previous without an inverted range',
  async (total) => {
    api.literature.searchSource
      .mockResolvedValueOnce(page([item('1')], { total: 41, searchableTotal: 41, nextOffset: 20 }))
      .mockResolvedValueOnce(page([], { total, searchableTotal: total, offset: 20 }))
      .mockResolvedValueOnce(page([item('1')], { total: 18, searchableTotal: 18 }))
    open()
    await search()
    select()
    fireEvent.click(screen.getByRole('button', { name: 'Next page' }))
    await screen.findByText(
      total ? 'No references on this page' : 'No references matched this query.'
    )
    expect(screen.queryByText(/^Showing /u)).toBeNull()
    expect(
      screen.queryByText(
        'Some records lack the information needed for import or are temporarily unavailable.'
      )
    ).toBeNull()
    const previous = screen.getByRole('button', { name: 'Previous page' })
    expect(previous).toMatchObject({ disabled: false })
    expect(screen.getByRole('button', { name: 'Next page' })).toMatchObject({ disabled: true })
    expect(screen.getByRole('button', { name: 'Import 1 reference' })).toMatchObject({
      disabled: false
    })
    fireEvent.click(previous)
    await screen.findByRole('checkbox', { name: 'Paper 1' })
    expect(api.literature.searchSource).toHaveBeenLastCalledWith(
      expect.objectContaining({ offset: 0 })
    )
    expect(screen.getByRole('checkbox', { name: 'Paper 1' })).toMatchObject({ checked: true })
  }
)

it('preserves cross-page selections while editing and resets them on a different submitted query', async () => {
  api.literature.searchSource
    .mockResolvedValueOnce(page([item('1')], { total: 21, searchableTotal: 21, nextOffset: 20 }))
    .mockResolvedValueOnce(page([item('2')], { total: 21, searchableTotal: 21, offset: 20 }))
  open()
  await search()
  select()
  expect(screen.getByRole('button', { name: 'Import 1 reference' })).not.toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Next page' }))
  await screen.findByRole('checkbox', { name: 'Paper 2' })
  expect(api.literature.searchSource.mock.calls[1][0]).toMatchObject({
    source: 'pubmed',
    query: 'gene',
    offset: 20,
    limit: 20
  })
  select('2')
  expect(screen.getByRole('button', { name: 'Import 2 references' })).not.toBeNull()
  enter('draft')
  expect(screen.getByRole('heading', { name: '21 matching references for “gene”' })).not.toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Previous page' }))
  await screen.findByRole('checkbox', { name: 'Paper 1' })
  expect(api.literature.searchSource).toHaveBeenLastCalledWith(
    expect.objectContaining({ query: 'gene', offset: 0 })
  )
  expect(screen.getByRole('heading', { name: '1 matching reference for “gene”' })).not.toBeNull()
  enter('gene ')
  expect(screen.getByRole('heading', { name: '1 matching reference' })).not.toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Search' }))
  await waitFor(() =>
    expect(screen.getByRole('button', { name: 'Import 2 references' })).toMatchObject({
      disabled: false
    })
  )
  api.literature.searchSource.mockResolvedValueOnce(page([item('3')], { query: 'new query' }))
  enter('new query')
  expect(screen.getByRole('checkbox', { name: 'Paper 1' })).toMatchObject({ checked: true })
  expect(screen.getByRole('button', { name: 'Import 2 references' })).not.toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Search' }))
  await waitFor(() =>
    expect(api.literature.searchSource).toHaveBeenLastCalledWith(
      expect.objectContaining({ query: 'new query', offset: 0 })
    )
  )
  expect(screen.getByRole('button', { name: 'Import references' })).not.toBeNull()
  await screen.findByRole('checkbox', { name: 'Paper 3' })
  expect(screen.getByRole('heading', { name: '1 matching reference' })).not.toBeNull()
})

it('imports the refreshed metadata of a selected reference when revisiting its page', async () => {
  const original = item('1')
  const updated: LiteratureItemInput = {
    ...original,
    title: 'Corrected title',
    identifiers: [
      ...original.identifiers,
      { scheme: 'doi', value: '10.1000/example', isPrimary: false }
    ]
  }
  const other = item('2')
  const firstPage = { total: 21, searchableTotal: 21, nextOffset: 20 }
  api.literature.searchSource
    .mockResolvedValueOnce(page([original], firstPage))
    .mockResolvedValueOnce(page([other], { total: 21, searchableTotal: 21, offset: 20 }))
    .mockResolvedValueOnce(page([updated], firstPage))
  open()
  await search()
  select('1')
  fireEvent.click(screen.getByRole('button', { name: 'Next page' }))
  await screen.findByRole('checkbox', { name: other.title })
  select('2')
  fireEvent.click(screen.getByRole('button', { name: 'Previous page' }))
  const refreshed = await screen.findByRole('checkbox', { name: updated.title })
  expect((refreshed as HTMLInputElement).checked).toBe(true)
  commit()
  await waitFor(() => expect(onImported).toHaveBeenCalledOnce())
  const calls = api.literature.importRecords.mock.calls.map(([request]) => request)
  expect(calls.slice(-2)).toEqual([
    { mode: 'preview', items: [updated, other] },
    {
      mode: 'commit',
      items: [updated, other],
      onTrashedMatch: 'reject',
      collectionId: 'collection-1'
    }
  ])
})

it('drops a selected Trash match on a page revisit and imports only the other page selection', async () => {
  const first = item('1')
  const second = item('2')
  const newlyVisible = item('3')
  const revisited = [first, newlyVisible]
  const firstPage = { total: 21, searchableTotal: 21, nextOffset: 20 }
  api.literature.searchSource
    .mockResolvedValueOnce(page([first], firstPage))
    .mockResolvedValueOnce(page([second], { total: 21, searchableTotal: 21, offset: 20 }))
    .mockResolvedValueOnce(page(revisited, firstPage))
  open()
  await search()
  select('1')
  fireEvent.click(screen.getByRole('button', { name: 'Next page' }))
  await screen.findByRole('checkbox', { name: second.title })
  select('2')
  expect(screen.getByRole('button', { name: 'Import 2 references' })).not.toBeNull()

  const refreshed = preview(revisited, ['existing', 'ready'])
  refreshed.entries[0].existingItemInTrash = true
  api.literature.importRecords.mockResolvedValueOnce(refreshed)
  fireEvent.click(screen.getByRole('button', { name: 'Previous page' }))
  await screen.findByText('In Trash')
  expect(screen.getByRole('checkbox', { name: first.title })).toMatchObject({
    disabled: true,
    checked: false
  })
  expect(screen.getByRole('checkbox', { name: newlyVisible.title })).toMatchObject({
    disabled: false,
    checked: false
  })
  fireEvent.click(screen.getByRole('button', { name: 'Import 1 reference' }))
  await waitFor(() => expect(onImported).toHaveBeenCalledOnce())
  expect(api.literature.importRecords).toHaveBeenLastCalledWith({
    mode: 'commit',
    items: [second],
    onTrashedMatch: 'reject',
    collectionId: 'collection-1'
  })
})

it('imports two batches in the same results and closes only when requested', async () => {
  const papers = ['1', '2', '3', '4'].map(item)
  api.literature.searchSource.mockResolvedValue(page(papers))
  const savedIds: string[] = []
  api.literature.importRecords.mockImplementation(
    async ({ mode, items }: { mode: string; items: LiteratureItemInput[] }) => {
      const result = preview(items)
      if (mode !== 'commit') return result
      const itemIds = items.map((paper) => paper.identifiers[0].value)
      savedIds.push(...itemIds)
      return { ...result, imported: { itemIds, createdCount: itemIds.length, reusedCount: 0 } }
    }
  )
  api.literature.search.mockImplementation(async () => ({
    entries: savedIds.map((id) => existingView(id, ['collection-1'])),
    totalCount: savedIds.length
  }))
  open()
  await search()
  const dialog = screen.getByRole('dialog')
  for (const [first, second] of [
    ['1', '2'],
    ['3', '4']
  ]) {
    select(first)
    select(second)
    fireEvent.click(screen.getByRole('button', { name: 'Import 2 references' }))
    await waitFor(() =>
      expect(screen.getAllByText('Already in this collection')).toHaveLength(Number(second))
    )
    expect(screen.getByRole('dialog')).toBe(dialog)
    expect(screen.getByLabelText('Search query')).toHaveProperty('value', 'gene')
    expect(screen.getByRole('checkbox', { name: `Paper ${first}` })).toMatchObject({
      checked: false,
      disabled: true
    })
    expect(screen.getByRole('button', { name: 'Import references' })).toHaveProperty(
      'disabled',
      true
    )
    expect(onClose).not.toHaveBeenCalled()
  }
  expect(savedIds).toEqual(['1', '2', '3', '4'])
  expect(api.literature.searchSource).toHaveBeenCalledOnce()
  fireEvent.click(screen.getByText('Close', { selector: 'button' }))
  expect(onClose).toHaveBeenCalledExactlyOnceWith(true)
})

it('selects only available references on this page and imports the total selection across pages', async () => {
  const secondPageItems = [item('2'), item('3'), item('4')]
  const first = page([item('1')], { total: 23, searchableTotal: 23, nextOffset: 20 })
  const second = page(secondPageItems, { total: 23, searchableTotal: 23, offset: 20 })
  api.literature.searchSource
    .mockResolvedValueOnce(first)
    .mockResolvedValueOnce(second)
    .mockResolvedValueOnce(first)
  api.literature.importRecords
    .mockResolvedValueOnce(preview([item('1')]))
    .mockResolvedValueOnce(preview(secondPageItems, ['ready', 'existing', 'warning']))
  open()
  await search()
  expect(
    screen.queryByRole('checkbox', { name: 'Select all available references on this page' })
  ).toBeNull()
  expect(screen.getByRole('button', { name: 'Import references' })).toMatchObject({
    disabled: true
  })
  select()
  fireEvent.click(screen.getByRole('button', { name: 'Next page' }))
  await screen.findByRole('checkbox', { name: 'Paper 2' })
  const selectPage = screen.getByRole<HTMLInputElement>('checkbox', {
    name: 'Select all available references on this page'
  })
  select('2')
  expect(selectPage).toMatchObject({ indeterminate: true, checked: false })
  fireEvent.click(selectPage)
  expect(
    screen.getByRole('checkbox', { name: 'Select all available references on this page' })
  ).toBe(selectPage)
  expect(selectPage).toMatchObject({ indeterminate: false, checked: true })
  expect(screen.getByRole('button', { name: 'Import 3 references' })).not.toBeNull()
  expect((screen.getByRole('checkbox', { name: 'Paper 3' }) as HTMLInputElement).checked).toBe(
    false
  )
  fireEvent.click(selectPage)
  expect(selectPage).toMatchObject({ indeterminate: false, checked: false })
  expect(screen.getByRole('button', { name: 'Import 1 reference' })).not.toBeNull()
  fireEvent.click(selectPage)
  select('2')
  fireEvent.click(screen.getByRole('button', { name: 'Previous page' }))
  const firstCheckbox = await screen.findByRole<HTMLInputElement>('checkbox', { name: 'Paper 1' })
  expect(firstCheckbox.checked).toBe(true)
  expect(screen.getByRole('button', { name: 'Import 2 references' })).not.toBeNull()
  commit()
  await waitFor(() => expect(onImported).toHaveBeenCalledOnce())
  expect(
    api.literature.importRecords.mock.calls.filter(([request]) => request.mode === 'commit')
  ).toHaveLength(1)
  expect(api.literature.importRecords).toHaveBeenLastCalledWith({
    mode: 'commit',
    onTrashedMatch: 'reject',
    items: [item('1'), item('4')],
    collectionId: 'collection-1'
  })
})

it('hides the page selection control when no row can be changed', async () => {
  api.literature.importRecords.mockResolvedValueOnce(preview([item('1')], ['existing']))
  open()
  await search()
  expect(screen.queryByRole('button', { name: 'Next page' })).toBeNull()
  expect(screen.queryByRole('button', { name: 'Previous page' })).toBeNull()
  expect(screen.queryByText('Showing 1–1 of 1')).toBeNull()
  expect(screen.getByPlaceholderText('e.g., sleep AND cognition')).toBe(
    screen.getByLabelText('Search query')
  )
  expect(
    screen.queryByRole('checkbox', { name: 'Select all available references on this page' })
  ).toBeNull()
  expect(screen.queryByLabelText('Results per page')).toBeNull()
  expect(screen.getByRole('button', { name: 'Import references' })).not.toBeNull()
})

it('rechecks the whole selected batch before writing and removes references imported by another actor', async () => {
  open()
  await search()
  select()
  api.literature.importRecords.mockResolvedValueOnce(preview([item('1')], ['existing']))
  commit()
  const alert = await screen.findByRole('alert')
  expect(alert.textContent).toContain('Paper 1 (Already in library)')
  expect(alert.closest('section')?.querySelector('details')).toBeNull()
  expect(screen.getByRole('button', { name: 'Import references' })).not.toBeNull()
  expect(screen.getByRole('checkbox', { name: 'Paper 1' }).hasAttribute('disabled')).toBe(true)
  expect(
    api.literature.importRecords.mock.calls.some(([request]) => request.mode === 'commit')
  ).toBe(false)
})

it('lists reasons for additional removals and imports only the remaining cross-page selection', async () => {
  const remaining = item('1')
  const trashed = item('2')
  const conflicting = item('3')
  api.literature.searchSource
    .mockResolvedValueOnce(
      page([remaining, trashed], { total: 21, searchableTotal: 21, nextOffset: 20 })
    )
    .mockResolvedValueOnce(page([conflicting], { total: 21, searchableTotal: 21, offset: 20 }))
  open()
  await search()
  select('1')
  select('2')
  fireEvent.click(screen.getByRole('button', { name: 'Next page' }))
  await screen.findByRole('checkbox', { name: conflicting.title })
  select('3')
  const recheck = preview([remaining, trashed, conflicting], ['ready', 'existing', 'conflict'])
  recheck.entries[1].existingItemInTrash = true
  api.literature.importRecords.mockResolvedValueOnce(recheck)
  commit()
  const alert = await screen.findByRole('alert')
  expect(alert.textContent).toContain('Removed from selection: Paper 2 (In Trash).')
  const summary = within(alert.closest('section')!).getByText('Also removed: 1.')
  const details = summary.closest('details')!
  expect(details.open).toBe(false)
  fireEvent.click(summary)
  expect(details.open).toBe(true)
  const removed = within(details).getByRole('listitem')
  expect(removed.textContent).toContain(conflicting.title)
  expect(removed.textContent).toContain('Conflicting identifiers')
  expect(
    api.literature.importRecords.mock.calls.some(([request]) => request.mode === 'commit')
  ).toBe(false)
  fireEvent.click(screen.getByRole('button', { name: 'Import 1 reference' }))
  await waitFor(() => expect(onImported).toHaveBeenCalledOnce())
  expect(api.literature.importRecords).toHaveBeenLastCalledWith({
    mode: 'commit',
    items: [remaining],
    onTrashedMatch: 'reject',
    collectionId: 'collection-1'
  })
})

it('distinguishes matches in Trash on search and on a later recheck', async () => {
  const items = [item('1'), item('2')]
  const initial = preview(items, ['ready', 'existing'])
  initial.entries[1].existingItemInTrash = true
  api.literature.searchSource.mockResolvedValue(page(items))
  api.literature.importRecords.mockResolvedValueOnce(initial)
  open()
  await search()
  expect(screen.getByRole('checkbox', { name: 'Paper 2' }).hasAttribute('disabled')).toBe(true)
  expect(screen.getByText('Restore this reference from Trash to use it again.')).not.toBeNull()
  select()
  const recheck = preview([items[0]], ['existing'])
  recheck.entries[0].existingItemInTrash = true
  api.literature.importRecords.mockResolvedValueOnce(recheck)
  commit()
  await screen.findByRole('alert')
  expect(screen.getAllByText('In Trash')).toHaveLength(2)
  expect(screen.getByRole('button', { name: 'Import references' }).hasAttribute('disabled')).toBe(
    true
  )
})

it('keeps valid results available and identifies unmatched query terms', async () => {
  api.literature.searchSource.mockResolvedValue(page([item('1')], { unmatchedTerms: ['missing'] }))
  open()
  await search()
  expect(screen.getByText('PubMed did not apply these terms as entered: missing')).not.toBeNull()
  select()
  expect(screen.getByRole('button', { name: 'Import 1 reference' })).not.toBeNull()
})

it('updates the selection after a transactional Trash rejection without retrying the write', async () => {
  const items = [item('1'), item('2')]
  api.literature.searchSource.mockResolvedValue(page(items))
  open()
  await search()
  select('1')
  select('2')
  const after = preview(items, ['existing', 'ready'])
  after.entries[0].existingItemInTrash = true
  api.literature.importRecords
    .mockResolvedValueOnce(preview(items))
    .mockRejectedValueOnce(
      new ApplicationCommandError('command-failed', '[literature-import:trashed-match]')
    )
    .mockResolvedValueOnce(after)
  commit()
  expect((await screen.findByRole('alert')).textContent).toContain('Paper 1 (In Trash)')
  expect(screen.getByText('In Trash')).not.toBeNull()
  expect(screen.getByRole('button', { name: 'Import 1 reference' })).not.toBeNull()
  expect((screen.getByRole('checkbox', { name: 'Paper 2' }) as HTMLInputElement).checked).toBe(true)
  expect(onImported).not.toHaveBeenCalled()
  expect(
    api.literature.importRecords.mock.calls.filter(([request]) => request.mode === 'commit')
  ).toHaveLength(1)
})

it('deduplicates commits and retries failed project membership without writing the imported references again', async () => {
  const pending = deferred<
    ReturnType<typeof preview> & {
      imported: { itemIds: string[]; createdCount: number; reusedCount: number }
    }
  >()
  api.literature.transact
    .mockRejectedValueOnce(new Error('Destination unavailable'))
    .mockResolvedValueOnce({})
  const project = { name: 'Captured project', projectId: 'project-1' }
  open(project, [{ name: 'All references' }, project])
  await search()
  select()
  api.literature.importRecords
    .mockImplementationOnce(async () => preview([item('1')]))
    .mockReturnValueOnce(pending.promise)
  const importButton = screen.getByRole('button', { name: /^Import (?:\d+ )?references?$/u })
  fireEvent.click(importButton)
  fireEvent.click(importButton)
  await waitFor(() =>
    expect(
      api.literature.importRecords.mock.calls.filter(([request]) => request.mode === 'commit')
    ).toHaveLength(1)
  )
  expect(screen.getByText('Close', { selector: 'button' }).hasAttribute('disabled')).toBe(true)
  expect(screen.getByRole('button', { name: 'Import to: Captured project' })).toMatchObject({
    disabled: true
  })
  await act(async () =>
    pending.resolve({
      ...preview([item('1')]),
      imported: { itemIds: ['saved-1'], createdCount: 1, reusedCount: 0 }
    })
  )
  expect((await screen.findByRole('alert')).textContent).toContain('References were saved')
  expect(screen.getByRole('button', { name: 'Import to: Captured project' })).toMatchObject({
    disabled: true
  })
  expect(onDestinationChange).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
  await waitFor(() =>
    expect(onImported).toHaveBeenCalledExactlyOnceWith({
      itemIds: ['saved-1'],
      createdCount: 1,
      reusedCount: 0
    })
  )
  expect(
    api.literature.importRecords.mock.calls.filter(([request]) => request.mode === 'commit')
  ).toHaveLength(1)
  expect(api.literature.transact).toHaveBeenCalledTimes(2)
  expect(api.literature.transact).toHaveBeenLastCalledWith({
    kind: 'set-project-items',
    projectId: 'project-1',
    itemIds: ['saved-1'],
    included: true,
    source: 'library'
  })
})

it('keeps a failed query editable, focuses the error, and permits retry', async () => {
  api.literature.searchSource.mockRejectedValueOnce(new Error('Network unavailable'))
  open()
  enter()
  fireEvent.click(screen.getByRole('button', { name: 'Search' }))
  const error = await screen.findByRole('alert')
  await waitFor(() => expect(document.activeElement).toBe(error.closest('[tabindex="-1"]')))
  expect((screen.getByLabelText('Search query') as HTMLInputElement).value).toBe('gene')
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
  expect(await screen.findByRole('checkbox', { name: 'Paper 1' })).not.toBeNull()
})

it('blocks import when checking against the library fails and allows a fresh search', async () => {
  api.literature.importRecords.mockRejectedValueOnce(new Error('Library unavailable'))
  open()
  enter()
  fireEvent.click(screen.getByRole('button', { name: 'Search' }))
  expect((await screen.findByRole('alert')).textContent).toContain('checked against your library')
  expect(screen.queryByRole('checkbox', { name: 'Paper 1' })).toBeNull()
  expect(
    screen.getByRole('button', { name: /^Import (?:\d+ )?references?$/u }).hasAttribute('disabled')
  ).toBe(true)
  fireEvent.click(screen.getByRole('button', { name: 'Search' }))
  await screen.findByRole('checkbox', { name: 'Paper 1' })
})

it('retains the visible page and editable selection when the next page cannot be checked, then retries the same offset', async () => {
  const first = page([item('1')], { total: 21, searchableTotal: 21, nextOffset: 20 })
  const second = page([item('2')], { total: 21, searchableTotal: 21, offset: 20 })
  api.literature.searchSource
    .mockResolvedValueOnce(first)
    .mockResolvedValueOnce(second)
    .mockResolvedValueOnce(second)
  open()
  await search()
  select('1')
  enter('unsubmitted draft')
  api.literature.importRecords.mockRejectedValueOnce(new Error('Library unavailable'))
  fireEvent.click(screen.getByRole('button', { name: 'Next page' }))
  expect((await screen.findByRole('alert')).textContent).toContain('checked against your library')
  expect((screen.getByRole('checkbox', { name: 'Paper 1' }) as HTMLInputElement).checked).toBe(true)
  expect(screen.queryByRole('checkbox', { name: 'Paper 2' })).toBeNull()
  expect(screen.getByRole('button', { name: 'Next page' }).hasAttribute('disabled')).toBe(false)
  select('1')
  expect(screen.getByRole('button', { name: 'Import references' })).not.toBeNull()
  expect(screen.getByRole('button', { name: 'Import references' }).hasAttribute('disabled')).toBe(
    true
  )
  select('1')
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
  await screen.findByRole('checkbox', { name: 'Paper 2' })
  expect(api.literature.searchSource.mock.calls.map(([request]) => request.offset)).toEqual([
    0, 20, 20
  ])
  expect(api.literature.searchSource).toHaveBeenLastCalledWith(
    expect.objectContaining({ query: 'gene', limit: 20 })
  )
  expect(screen.getByLabelText('Search query')).toMatchObject({ value: 'unsubmitted draft' })
  expect(screen.queryByRole('alert')).toBeNull()
  expect(screen.getByRole('button', { name: 'Import 1 reference' })).not.toBeNull()
  select('2')
  commit()
  await waitFor(() => expect(onImported).toHaveBeenCalledOnce())
  expect(api.literature.importRecords).toHaveBeenLastCalledWith({
    mode: 'commit',
    onTrashedMatch: 'reject',
    items: [item('1'), item('2')],
    collectionId: 'collection-1'
  })
})

it('retries the requested page size and discards the retry after a draft edit', async () => {
  api.literature.searchSource
    .mockResolvedValueOnce(page([item('1')], { total: 51, searchableTotal: 51, nextOffset: 20 }))
    .mockRejectedValueOnce(new Error('offline'))
    .mockRejectedValueOnce(new Error('offline'))
  open()
  await search()
  await changePageSize('50')
  fireEvent.click(await screen.findByRole('button', { name: 'Retry' }))
  await screen.findByRole('alert')
  expect(api.literature.searchSource).toHaveBeenLastCalledWith(
    expect.objectContaining({ query: 'gene', offset: 0, limit: 50 })
  )
  enter('another search')
  expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull()
  expect(screen.queryByRole('alert')).toBeNull()
})

it('retains an oversized selection and imports after the user reduces it', async () => {
  const largeAbstract = 'a'.repeat(17 * 1024 * 1024)
  api.literature.searchSource.mockResolvedValueOnce(
    page(['1', '2'].map((id) => ({ ...item(id), abstract: largeAbstract })))
  )
  open()
  await search()
  select('1')
  select('2')
  const previewCalls = api.literature.importRecords.mock.calls.length
  commit()
  expect((await screen.findByRole('alert')).textContent).toContain('Select fewer references')
  expect(api.literature.importRecords).toHaveBeenCalledTimes(previewCalls)
  expect(screen.getByRole('button', { name: 'Import 2 references' })).toBeTruthy()
  select('2')
  commit()
  await waitFor(() => expect(onImported).toHaveBeenCalledOnce())
})

it('preserves an overlong query and requires correction before submitting', async () => {
  open()
  const query = screen.getByRole<HTMLInputElement>('textbox', { name: 'Search query' })
  const atLimit = 'a'.repeat(4096)
  enter(atLimit + ' NOT retracted')
  expect(query.maxLength).toBe(-1)
  expect(query.value).toBe(atLimit + ' NOT retracted')
  expect(query.getAttribute('aria-invalid')).toBe('true')
  expect(document.getElementById(query.getAttribute('aria-describedby')!)?.textContent).toBe(
    'Query too long (4110/4096).'
  )
  expect(screen.getByRole('button', { name: 'Search' })).toMatchObject({ disabled: true })
  fireEvent.submit(query.form!)
  expect(api.literature.searchSource).not.toHaveBeenCalled()
  enter(atLimit)
  expect(query.hasAttribute('aria-invalid')).toBe(false)
  fireEvent.click(screen.getByRole('button', { name: 'Search' }))
  await screen.findByRole('checkbox', { name: 'Paper 1' })
  expect(api.literature.searchSource).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ query: atLimit })
  )
})

it.each([false, true])(
  'keeps books separate from retrieval failures (missing record: %s)',
  async (missing) => {
    api.literature.searchSource.mockResolvedValueOnce(
      page([item('1')], {
        total: missing ? 3 : 2,
        searchableTotal: missing ? 3 : 2,
        omittedPmids: missing ? ['2', '3'] : ['2'],
        unsupportedBookPmids: ['2']
      })
    )
    open()
    await search()
    expect(
      screen.getByText('Books and book chapters in these results cannot be imported yet.')
    ).toBeTruthy()
    expect(
      Boolean(
        screen.queryByText(
          'Some records lack the information needed for import or are temporarily unavailable.'
        )
      )
    ).toBe(missing)
    select()
    commit()
    await waitFor(() => expect(onImported).toHaveBeenCalledOnce())
    expect(api.literature.importRecords).toHaveBeenLastCalledWith(
      expect.objectContaining({ mode: 'commit', items: [item('1')] })
    )
  }
)

it.each(['close', 'unmount'] as const)(
  'cancels a pending search on %s and ignores its late result',
  async (exit) => {
    const pending = deferred<LiteratureSourceSearchResult>()
    api.literature.searchSource.mockReturnValueOnce(pending.promise)
    const view = open()
    enter()
    fireEvent.click(screen.getByRole('button', { name: 'Search' }))
    const requestId = api.literature.searchSource.mock.calls[0][0].requestId
    if (exit === 'close') {
      fireEvent.click(screen.getByText('Close', { selector: 'button' }))
      expect(onClose).toHaveBeenCalledExactlyOnceWith(false)
    } else view.unmount()
    expect(api.literature.cancelRelated).toHaveBeenCalledExactlyOnceWith({ requestId })
    await act(async () => pending.resolve(page()))
    expect(api.literature.importRecords).not.toHaveBeenCalled()
    expect(onImported).not.toHaveBeenCalled()
  }
)

it('shows a true empty result and the provider access limit without offering an empty import', async () => {
  const pending = deferred<LiteratureSourceSearchResult>()
  api.literature.searchSource
    .mockReturnValueOnce(pending.promise)
    .mockResolvedValueOnce(
      page([], { total: 12000, searchableTotal: 9999, offset: 9980, omittedPmids: ['1'] })
    )
  open()
  expect(screen.getByRole('status').textContent).toContain('Enter keywords or a PubMed query')
  enter()
  fireEvent.click(screen.getByRole('button', { name: 'Search' }))
  expect(screen.getByRole('status').textContent).toBe('Searching…')
  await act(async () => pending.resolve(page([])))
  await screen.findByText('No references matched this query.')
  expect(
    screen.getByRole('button', { name: /^Import (?:\d+ )?references?$/u }).hasAttribute('disabled')
  ).toBe(true)
  fireEvent.click(screen.getByRole('button', { name: 'Search' }))
  expect(
    await screen.findByText(
      'PubMed exposes only the first 9999 matches. Narrow your query to find more specific references.'
    )
  ).not.toBeNull()
  expect(screen.getByRole('button', { name: 'Next page' }).hasAttribute('disabled')).toBe(true)
  expect(
    screen.getByText(
      'Some records lack the information needed for import or are temporarily unavailable.'
    )
  ).not.toBeNull()
  expect(screen.getByRole('heading', { name: '12000 matching references' })).toBeTruthy()
  expect(screen.getByText('Showing 9981–9999 of 9999')).toBeTruthy()
  expect(screen.queryByText('No references matched this query.')).toBeNull()
  expect(screen.queryByText('No references on this page')).toBeNull()
})

it('shows import warnings while keeping incomplete references selectable', async () => {
  const result = preview([item('1')], ['warning'])
  result.entries[0].warnings = [
    'missing-authors',
    'missing-year',
    'missing-container-title',
    'uncertain-author-name'
  ]
  api.literature.importRecords.mockResolvedValueOnce(result)
  open()
  await search()
  expect(
    screen.getByText(
      'Missing authors · Missing year · Missing journal or venue · Check author names. Original text is kept in Extra.'
    )
  ).not.toBeNull()
  expect(screen.getByRole('checkbox', { name: 'Paper 1' }).hasAttribute('disabled')).toBe(false)
})

it.each([
  ['disabled', 'Enable the PubMed Connector in Settings → Connectors, then search again.'],
  ['denied', 'This PubMed search was not authorized.'],
  ['rate-limited', 'PubMed is limiting requests. Try again later.']
])(
  'shows safe %s guidance from the application command error without automatic retries',
  async (reason, message) => {
    api.literature.searchSource.mockRejectedValueOnce(
      new ApplicationCommandError('command-failed', `[literature-source-search:${reason}]`)
    )
    open()
    enter()
    fireEvent.click(screen.getByRole('button', { name: 'Search' }))
    expect((await screen.findByRole('alert')).textContent).toContain(message)
    expect(api.literature.searchSource).toHaveBeenCalledOnce()
    expect(Boolean(screen.queryByRole('button', { name: 'Retry' }))).toBe(reason === 'rate-limited')
    expect(screen.queryByText(/literature-source-search:/u)).toBeNull()
  }
)

it('permits closing a saved import with a failed destination and never retries the write after close', async () => {
  api.literature.transact.mockRejectedValueOnce(new Error('Destination unavailable'))
  open({ name: 'Project', projectId: 'project-1' })
  await search()
  select()
  commit()
  await screen.findByRole('alert')
  expect(screen.getByLabelText('Search query').hasAttribute('disabled')).toBe(false)
  expect(screen.getByLabelText('Search query').closest('fieldset')?.disabled).toBe(true)
  expect(screen.queryByRole('button', { name: 'Cancel' })).toBeNull()
  fireEvent.click(screen.getByText('Close', { selector: 'button' }))
  expect(onClose).toHaveBeenCalledExactlyOnceWith(true)
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
  expect(api.literature.transact).toHaveBeenCalledOnce()
  expect(
    api.literature.importRecords.mock.calls.filter(([request]) => request.mode === 'commit')
  ).toHaveLength(1)
})

it('changes page size from the results and retains the selection', async () => {
  api.literature.searchSource
    .mockResolvedValueOnce(page([item('1')], { total: 21, searchableTotal: 21, nextOffset: 20 }))
    .mockResolvedValueOnce(page([item('1'), item('2')], { total: 21, searchableTotal: 21 }))
    .mockResolvedValueOnce(page([item('1')], { total: 21, searchableTotal: 21, nextOffset: 20 }))
  open({ name: 'All references' })
  expect(screen.getByRole('button', { name: 'Import to: Library' })).toMatchObject({
    disabled: true
  })
  await search()
  select()
  await changePageSize('50')
  await screen.findByRole('checkbox', { name: 'Paper 2' })
  expect(api.literature.searchSource).toHaveBeenLastCalledWith(
    expect.objectContaining({ limit: 50, offset: 0 })
  )
  expect(screen.getByRole('button', { name: 'Import 1 reference' })).not.toBeNull()
  expect(screen.queryByRole('button', { name: 'Next page' })).toBeNull()
  await changePageSize('20')
  await screen.findByRole('button', { name: 'Next page' })
  expect(api.literature.searchSource).toHaveBeenLastCalledWith(
    expect.objectContaining({ limit: 20, offset: 0 })
  )
  expect(screen.getByRole('checkbox', { name: 'Paper 1' })).toMatchObject({ checked: true })
})
