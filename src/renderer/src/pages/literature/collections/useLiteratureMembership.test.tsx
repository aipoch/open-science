// @vitest-environment jsdom
import { act, cleanup } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { createLiteratureDetailController } from '@aipoch/literature-library/client'
import {
  literatureItemViewSchema,
  type LiteratureCatalogCommand,
  type LiteratureCatalogReceipt
} from '@aipoch/literature-library/contracts'
import { createLiteratureTestRenderer } from '../../../../../../test/renderer/literature'
import { createLiteratureSelectionStore } from '../list/literature-selection'
import { useLiteratureMembership } from './useLiteratureMembership'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

const ids = Array.from({ length: 201 }, (_, i) => `item-${i}`)
const linked: LiteratureCatalogReceipt = { kind: 'item', id: ids[0], state: 'linked' }
const created: LiteratureCatalogReceipt = { kind: 'collection', id: 'target' }

// eslint-disable-next-line @typescript-eslint/explicit-function-return-type -- Keep the inferred hook result and typed Vitest mocks.
function mountMembership() {
  const transact = vi.fn<(command: LiteratureCatalogCommand) => Promise<LiteratureCatalogReceipt>>()
  vi.stubGlobal('api', { literature: { transact } })
  const { renderHook } = createLiteratureTestRenderer({ api: window.api })
  const selectionStore = createLiteratureSelectionStore()
  selectionStore.replace(ids)
  const detailController = createLiteratureDetailController(async (id) =>
    literatureItemViewSchema.parse({
      id,
      item: { itemType: 'journalArticle', title: id },
      attachments: [],
      projectIds: [],
      collectionIds: [],
      metadataRevision: 1,
      createdAt: 1,
      updatedAt: 1
    })
  )
  const props = {
    collectionId: 'source',
    linkScopeRef: { current: 'source' },
    selectionStore,
    detailController,
    isBatching: false,
    setIsBatching: vi.fn(),
    setError: vi.fn(),
    resolveSelectedItemIds: async () => [...selectionStore.getSnapshot().selectedIds],
    loadEntries: vi.fn().mockResolvedValue(true),
    loadCollections: vi.fn().mockResolvedValue(undefined),
    loadProjectCounts: vi.fn().mockResolvedValue(undefined)
  }
  const { result, rerender } = renderHook(() =>
    useLiteratureMembership({ ...props, entriesKey: props.linkScopeRef.current })
  )
  return { props, result, rerender, transact }
}

it.each(['project', 'new collection'] as const)(
  'retries only uncommitted %s memberships using the original destination',
  async (destination) => {
    const { result, transact, props } = mountMembership()
    // Fail the second project batch or the first membership batch after creating a collection.
    transact
      .mockResolvedValueOnce(destination === 'project' ? linked : created)
      .mockRejectedValueOnce(new Error('Batch failed'))
      .mockResolvedValue(linked)
    await act(async () => {
      if (destination === 'project') await result.current.addSelectedItemsToProject('target')
      else expect(await result.current.createCollectionForSelection('Target')).toBe(true)
    })
    const failure = result.current.linkFailure!
    const command =
      destination === 'project'
        ? { kind: 'set-project-items', projectId: 'target', included: true, source: 'library' }
        : {
            kind: 'move-collection-items',
            sourceCollectionId: 'source',
            targetCollectionId: 'target'
          }
    const completed = destination === 'project' ? 200 : 0
    expect(failure).toEqual({
      command,
      itemIds: ids.slice(completed),
      completed,
      skipped: 0,
      selection: props.selectionStore.getSnapshot(),
      scopeKey: 'source'
    })
    expect(failure.selection).toBe(props.selectionStore.getSnapshot())
    expect([...props.selectionStore.getSnapshot().selectedIds]).toEqual(failure.itemIds)
    expect(props.loadEntries).toHaveBeenCalledWith(true)
    expect(props.loadProjectCounts).toHaveBeenCalledOnce()
    const firstBatch = { ...command, itemIds: ids.slice(0, 200) }
    const lastBatch = { ...command, itemIds: ids.slice(200) }
    await act(() => result.current.retryLinkBatch(failure))
    expect(transact.mock.calls.map(([call]) => call)).toEqual(
      destination === 'project'
        ? [firstBatch, lastBatch, lastBatch]
        : [{ kind: 'create-collection', name: 'Target' }, firstBatch, firstBatch, lastBatch]
    )
    expect(props.selectionStore.getSnapshot().selectedIds.size).toBe(0)
    expect(result.current.linkFailure).toBeUndefined()
    expect(props.loadProjectCounts).toHaveBeenCalledTimes(2)
  }
)

it.each(['project', 'move'] as const)(
  'preserves a changed selection when a %s retry only partly succeeds',
  async (destination) => {
    const { result, transact, props } = mountMembership()
    transact
      .mockRejectedValueOnce(new Error('First attempt failed'))
      .mockResolvedValueOnce(linked)
      .mockRejectedValueOnce(new Error('Last batch failed'))
      .mockResolvedValueOnce(linked)
    await act(() =>
      destination === 'project'
        ? result.current.addSelectedItemsToProject('target')
        : result.current.moveSelectedItems('target')
    )
    props.selectionStore.replace(['item-0', 'item-200', 'other'])
    await act(() => result.current.retryLinkBatch(result.current.linkFailure!))
    expect(result.current.linkFailure?.itemIds).toEqual(['item-200'])
    expect
      .soft([...props.selectionStore.getSnapshot().selectedIds])
      .toEqual(destination === 'move' ? ['item-200', 'other'] : ['item-0', 'item-200', 'other'])
    await act(() => result.current.retryLinkBatch(result.current.linkFailure!))
    expect([...props.selectionStore.getSnapshot().selectedIds]).toEqual(
      destination === 'move' ? ['other'] : ['item-0', 'item-200', 'other']
    )
    expect(transact.mock.calls.map(([command]) => 'itemIds' in command && command.itemIds)).toEqual(
      [ids.slice(0, 200), ids.slice(0, 200), ['item-200'], ['item-200']]
    )
  }
)

it('drops unavailable retry IDs from a changed selection without losing active references', async () => {
  const { result, transact, props } = mountMembership()
  props.selectionStore.replace(['gone', 'active'])
  transact.mockRejectedValueOnce(new Error('Link failed')).mockResolvedValue(linked)
  await act(() => result.current.addSelectedItemsToProject('target'))
  props.selectionStore.replace(['gone', 'active', 'other'])
  vi.spyOn(props.detailController, 'read').mockResolvedValueOnce(undefined)
  await act(() => result.current.retryLinkBatch(result.current.linkFailure!))
  expect(transact).toHaveBeenLastCalledWith(expect.objectContaining({ itemIds: ['active'] }))
  expect([...props.selectionStore.getSnapshot().selectedIds]).toEqual(['active', 'other'])
  expect(result.current.linkFailure?.skipped).toBe(1)
})

it('publishes one selection change for a batch of vanished rows and none on repeat', () => {
  const store = createLiteratureSelectionStore()
  store.replace(ids)
  const listener = vi.fn()
  store.subscribe(listener)
  const vanished = ids.slice(0, 100)
  store.removeItems(vanished)
  expect([...store.getSnapshot().selectedIds]).toEqual(ids.slice(100))
  store.removeItems(vanished)
  expect(listener).toHaveBeenCalledTimes(1)
})

it('keeps a different selection of the same size when retrying a project link', async () => {
  const { result, transact, props } = mountMembership()
  props.selectionStore.replace(['first', 'second'])
  transact.mockRejectedValueOnce(new Error('Link failed')).mockResolvedValue(linked)
  await act(() => result.current.addSelectedItemsToProject('target'))
  props.selectionStore.replace(['second', 'third'])
  await act(() => result.current.retryLinkBatch(result.current.linkFailure!))
  expect(transact).toHaveBeenLastCalledWith(
    expect.objectContaining({ itemIds: ['first', 'second'] })
  )
  expect([...props.selectionStore.getSnapshot().selectedIds]).toEqual(['second', 'third'])
})

it('keeps cross-page exclusions for references still in the source after a move retry', async () => {
  const { result, transact, props } = mountMembership()
  transact.mockRejectedValueOnce(new Error('Move failed')).mockResolvedValue(linked)
  await act(() => result.current.moveSelectedItems('target'))
  props.selectionStore.selectAllMatching()
  props.selectionStore.toggle('item-0')
  props.selectionStore.toggle('other')
  await act(() => result.current.retryLinkBatch(result.current.linkFailure!))
  const selection = props.selectionStore.getSnapshot()
  expect(selection.allMatchingSelected).toBe(true)
  expect([...selection.excludedMatchingIds]).toEqual(['other'])
})

it('retries only the context row without replacing a separate selection', async () => {
  const { result, transact, props } = mountMembership()
  transact.mockRejectedValueOnce(new Error('Move failed')).mockResolvedValue(linked)
  await act(() => result.current.moveSelectedItems('target', 'outside'))
  expect([...props.selectionStore.getSnapshot().selectedIds]).toEqual(ids)
  await act(() => result.current.retryLinkBatch(result.current.linkFailure!))
  expect(transact.mock.calls.map(([command]) => command)).toEqual(
    Array(2).fill({
      kind: 'move-collection-items',
      sourceCollectionId: 'source',
      targetCollectionId: 'target',
      itemIds: ['outside']
    })
  )
  expect(result.current.linkFailure).toBeUndefined()
  expect([...props.selectionStore.getSnapshot().selectedIds]).toEqual(ids)
})

it('finishes the original move after navigation without clearing or refreshing the new selection', async () => {
  const { result, rerender, transact, props } = mountMembership()
  const pending = Promise.withResolvers<LiteratureCatalogReceipt>()
  const started = Promise.withResolvers<void>()
  transact
    .mockImplementationOnce(() => {
      started.resolve()
      return pending.promise
    })
    .mockResolvedValue(linked)
  await act(async () => {
    const moving = result.current.moveSelectedItems('target')
    await started.promise
    props.linkScopeRef.current = 'new scope'
    props.selectionStore.replace(['new item'])
    rerender()
    pending.resolve(linked)
    await moving
  })
  const move = {
    kind: 'move-collection-items',
    sourceCollectionId: 'source',
    targetCollectionId: 'target'
  }
  expect(transact.mock.calls.map(([call]) => call)).toEqual([
    { ...move, itemIds: ids.slice(0, 200) },
    { ...move, itemIds: ids.slice(200) }
  ])
  expect([...props.selectionStore.getSnapshot().selectedIds]).toEqual(['new item'])
  expect(props.loadEntries).not.toHaveBeenCalled()
  expect(props.loadCollections).toHaveBeenCalledOnce()
  expect(props.loadProjectCounts).toHaveBeenCalledOnce()
})
