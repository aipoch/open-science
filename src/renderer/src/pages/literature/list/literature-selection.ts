export type LiteratureSelectionSnapshot = Readonly<{
  selectedIds: ReadonlySet<string>
  allMatchingSelected: boolean
  excludedMatchingIds: ReadonlySet<string>
}>

export type LiteratureSelectionStore = Readonly<{
  getSnapshot: () => LiteratureSelectionSnapshot
  subscribe: (listener: () => void) => () => void
  clear: () => void
  remove: (itemId: string) => void
  removeItems: (itemIds: readonly string[]) => void
  finishBatch: (
    selection: LiteratureSelectionSnapshot | null,
    remaining: readonly string[],
    removed: readonly string[]
  ) => LiteratureSelectionSnapshot | null
  replace: (itemIds: Iterable<string>) => void
  selectAllMatching: () => void
  toggle: (itemId: string, rangeOrder?: readonly string[]) => void
}>

export const createLiteratureSelectionStore = (): LiteratureSelectionStore => {
  let snapshot: LiteratureSelectionSnapshot = {
    selectedIds: new Set(),
    allMatchingSelected: false,
    excludedMatchingIds: new Set()
  }
  let anchorId: string | undefined
  const listeners = new Set<() => void>()
  const publish = (next: LiteratureSelectionSnapshot): void => {
    snapshot = next
    listeners.forEach((listener) => listener())
  }

  const removeItems = (itemIds: readonly string[]): void => {
    const key = snapshot.allMatchingSelected ? 'excludedMatchingIds' : 'selectedIds'
    let ids: Set<string> | undefined
    for (const id of itemIds) {
      if (anchorId === id) anchorId = undefined
      if (!snapshot[key].has(id)) continue
      ids ??= new Set(snapshot[key])
      ids.delete(id)
    }
    if (ids) publish({ ...snapshot, [key]: ids })
  }

  const store: LiteratureSelectionStore = {
    getSnapshot: () => snapshot,
    subscribe: (listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    clear: () => {
      anchorId = undefined
      if (
        snapshot.selectedIds.size === 0 &&
        !snapshot.allMatchingSelected &&
        snapshot.excludedMatchingIds.size === 0
      ) {
        return
      }
      publish({
        selectedIds: new Set(),
        allMatchingSelected: false,
        excludedMatchingIds: new Set()
      })
    },
    remove: (itemId) => removeItems([itemId]),
    removeItems,
    finishBatch: (selection, remaining, removed) => {
      if (selection === snapshot) {
        if (remaining.length) store.replace(remaining)
        else store.clear()
        return store.getSnapshot()
      }
      removeItems(removed)
      return null
    },
    replace: (itemIds) => {
      anchorId = undefined
      publish({
        selectedIds: new Set(itemIds),
        allMatchingSelected: false,
        excludedMatchingIds: new Set()
      })
    },
    selectAllMatching: () => {
      anchorId = undefined
      publish({
        selectedIds: new Set(),
        allMatchingSelected: true,
        excludedMatchingIds: new Set()
      })
    },
    toggle: (itemId, rangeOrder) => {
      let targets = [itemId]
      if (rangeOrder && anchorId !== undefined) {
        const start = rangeOrder.indexOf(anchorId)
        const end = rangeOrder.indexOf(itemId)
        if (start !== -1 && end !== -1) {
          targets = rangeOrder.slice(Math.min(start, end), Math.max(start, end) + 1)
        }
      }
      const key = snapshot.allMatchingSelected ? 'excludedMatchingIds' : 'selectedIds'
      const ids = new Set(snapshot[key])
      const remove = ids.has(itemId)
      for (const target of targets) {
        if (remove) ids.delete(target)
        else ids.add(target)
      }
      anchorId = !snapshot.allMatchingSelected && ids.size === 0 ? undefined : itemId
      publish({ ...snapshot, [key]: ids })
    }
  }
  return store
}

export const isLiteratureItemSelected = (
  snapshot: LiteratureSelectionSnapshot,
  itemId: string
): boolean =>
  snapshot.allMatchingSelected
    ? !snapshot.excludedMatchingIds.has(itemId)
    : snapshot.selectedIds.has(itemId)

export const selectionForBatch = (
  selection: LiteratureSelectionSnapshot,
  itemIds?: readonly string[]
): LiteratureSelectionSnapshot | null =>
  itemIds?.length === 1 && !isLiteratureItemSelected(selection, itemIds[0]) ? null : selection

export const onlyMergedItemsSelected = (
  selection: LiteratureSelectionSnapshot,
  items: readonly { id: string; mergedIntoItemId?: string }[]
): boolean => {
  if (selection.allMatchingSelected) return false
  let remaining = selection.selectedIds.size
  for (const item of items) {
    if (!selection.selectedIds.has(item.id)) continue
    if (!item.mergedIntoItemId) return false
    remaining--
  }
  return remaining === 0
}
