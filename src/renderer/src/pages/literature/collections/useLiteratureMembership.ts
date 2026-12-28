import { useLiteratureHost } from '../renderer-host'
import type { LiteratureDetailController } from '@aipoch/literature-library/client'
import {
  LITERATURE_COLLECTION_NAME_CONFLICT,
  type LiteratureCatalogCommand
} from '@aipoch/literature-library/contracts'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import {
  selectionForBatch,
  type LiteratureSelectionSnapshot,
  type LiteratureSelectionStore
} from '../list/literature-selection'

const LITERATURE_BATCH_COMMAND_SIZE = 200

type LinkFailure = {
  command:
    | Omit<Extract<LiteratureCatalogCommand, { kind: 'move-collection-items' }>, 'itemIds'>
    | Omit<Extract<LiteratureCatalogCommand, { kind: 'set-project-items' }>, 'itemIds'>
  itemIds: readonly string[]
  completed: number
  scopeKey: string
  skipped: number
  selection: LiteratureSelectionSnapshot | null
}

/** One owner for association receipts and retries across selection and scope changes. */
export function useLiteratureMembership({
  collectionId,
  selectionStore,
  detailController,
  entriesKey,
  linkScopeRef,
  isBatching,
  setIsBatching,
  setError,
  resolveSelectedItemIds,
  loadEntries,
  loadCollections,
  loadProjectCounts
}: {
  collectionId?: string
  selectionStore: LiteratureSelectionStore
  detailController: LiteratureDetailController
  entriesKey: string
  linkScopeRef: React.RefObject<string>
  isBatching: boolean
  setIsBatching: (busy: boolean) => void
  setError: (message: string | undefined) => void
  resolveSelectedItemIds: () => Promise<string[]>
  loadEntries: (force?: boolean) => Promise<unknown>
  loadCollections: () => Promise<unknown>
  loadProjectCounts: () => Promise<void>
}): {
  linkFailure: LinkFailure | undefined
  setLinkFailure: React.Dispatch<React.SetStateAction<LinkFailure | undefined>>
  retryLinkBatch: (failure: LinkFailure) => Promise<void>
  moveSelectedItems: (collectionId: string, singleId?: string) => Promise<void>
  createCollectionForSelection: (name: string) => Promise<boolean>
  addSelectedItemsToProject: (projectId: string, singleId?: string) => Promise<void>
} {
  const { api: hostApi } = useLiteratureHost()

  const { t } = useTranslation()
  const [linkFailure, setLinkFailure] = useState<LinkFailure>()
  const runLinkBatch = async (
    command: LinkFailure['command'],
    itemIds?: readonly string[],
    retry?: LinkFailure
  ): Promise<void> => {
    const selection = retry
      ? retry.selection
      : selectionForBatch(selectionStore.getSnapshot(), itemIds)
    const moving = command.kind === 'move-collection-items' && command.sourceCollectionId
    const previousCompleted = retry?.completed ?? 0
    const scopeKey = entriesKey
    setIsBatching(true)
    setError(undefined)
    setLinkFailure(undefined)
    let resolvedIds: readonly string[] = itemIds ?? []
    let completed = 0
    let unavailable: string[] = []
    let skipped = retry?.skipped ?? 0
    try {
      resolvedIds = itemIds ?? (await resolveSelectedItemIds())
      if (retry) {
        const activeIds: string[] = []
        const skippedIds: string[] = []
        for (let offset = 0; offset < resolvedIds.length; offset += LITERATURE_BATCH_COMMAND_SIZE) {
          const batch = resolvedIds.slice(offset, offset + LITERATURE_BATCH_COMMAND_SIZE)
          const entries = await Promise.all(batch.map((id) => detailController.read(id)))
          entries.forEach((entry, index) => {
            // get resolves merged aliases; never redirect the original association intent.
            if (
              entry?.id === batch[index] &&
              entry.deletedAt === undefined &&
              entry.mergedIntoItemId === undefined
            )
              activeIds.push(batch[index])
            else skippedIds.push(batch[index])
          })
        }
        unavailable = skippedIds
        skipped += unavailable.length
        resolvedIds = activeIds
      }
      for (let offset = 0; offset < resolvedIds.length; offset += LITERATURE_BATCH_COMMAND_SIZE) {
        const batch = resolvedIds.slice(offset, offset + LITERATURE_BATCH_COMMAND_SIZE)
        await hostApi.literature.transact({ ...command, itemIds: [...batch] })
        completed += batch.length
      }
      if (linkScopeRef.current === scopeKey) {
        // A successful move retires the whole original request, including skipped IDs.
        selectionStore.finishBatch(selection, [], moving ? (itemIds ?? resolvedIds) : unavailable)
        if (skipped)
          setLinkFailure({
            command,
            itemIds: [],
            completed: previousCompleted + completed,
            scopeKey,
            skipped,
            selection: null
          })
      }
    } catch {
      if (linkScopeRef.current === scopeKey) {
        if (resolvedIds.length) {
          const remaining = resolvedIds.slice(completed)
          setLinkFailure({
            command,
            itemIds: remaining,
            completed: previousCompleted + completed,
            skipped,
            scopeKey,
            selection: selectionStore.finishBatch(
              selection,
              remaining,
              moving ? [...unavailable, ...resolvedIds.slice(0, completed)] : unavailable
            )
          })
        } else {
          setError(t('Selected references could not be loaded.'))
        }
      }
    } finally {
      const refreshed = await Promise.allSettled([
        ...(linkScopeRef.current === scopeKey ? [loadEntries(true)] : []),
        loadCollections(),
        loadProjectCounts()
      ])
      if (
        linkScopeRef.current === scopeKey &&
        refreshed.some((result) => result.status === 'rejected')
      ) {
        setError(t('Literature could not be loaded.'))
      }
      setIsBatching(false)
    }
  }

  const moveSelectedItems = async (
    targetCollectionId: string,
    singleId?: string
  ): Promise<void> => {
    if (!targetCollectionId || isBatching) return
    await runLinkBatch(
      {
        kind: 'move-collection-items',
        targetCollectionId,
        ...(collectionId ? { sourceCollectionId: collectionId } : {})
      },
      singleId ? [singleId] : undefined
    )
  }

  const createCollectionForSelection = async (name: string): Promise<boolean> => {
    const selection = selectionStore.getSnapshot()
    if (!name || (!selection.allMatchingSelected && selection.selectedIds.size === 0) || isBatching)
      return false
    setIsBatching(true)
    setError(undefined)
    const scopeKey = entriesKey
    try {
      // Resolve before creating so every continuation has a fixed reference set.
      const itemIds = await resolveSelectedItemIds()
      if (linkScopeRef.current !== scopeKey) return false
      const receipt = await hostApi.literature.transact({ kind: 'create-collection', name })
      void loadCollections().catch(() => undefined)
      await runLinkBatch(
        {
          kind: 'move-collection-items',
          targetCollectionId: receipt.id,
          ...(collectionId ? { sourceCollectionId: collectionId } : {})
        },
        itemIds
      )
      // Creation succeeded even if association needs Retry; retire the creation form.
      return true
    } catch (error) {
      if (linkScopeRef.current === scopeKey)
        setError(
          error instanceof Error && error.message.includes(LITERATURE_COLLECTION_NAME_CONFLICT)
            ? t('A collection with this name already exists at this level. Choose another name.')
            : t('Collection could not be created.')
        )
      return false
    } finally {
      setIsBatching(false)
    }
  }

  const addSelectedItemsToProject = async (projectId: string, singleId?: string): Promise<void> => {
    if (!projectId || isBatching) return
    await runLinkBatch(
      { kind: 'set-project-items', projectId, included: true, source: 'library' },
      singleId ? [singleId] : undefined
    )
  }

  return {
    linkFailure,
    setLinkFailure,
    retryLinkBatch: (failure) => runLinkBatch(failure.command, failure.itemIds, failure),
    moveSelectedItems,
    createCollectionForSelection,
    addSelectedItemsToProject
  }
}
