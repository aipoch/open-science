import { LITERATURE_RECORD_IMPORT_MAX_RECORDS } from '@aipoch/literature-citations/contracts'
import type { LiteratureItemInput } from '@aipoch/literature-library/item'

type SelectionRow = { key: string; item: LiteratureItemInput }
type Selection = ReadonlyMap<string, LiteratureItemInput>

export function canToggleSourceRow(selected: Selection, key: string): boolean {
  return selected.has(key) || selected.size < LITERATURE_RECORD_IMPORT_MAX_RECORDS
}

export function getPageSelection(
  available: readonly SelectionRow[],
  selected: Selection
): {
  selectedOnPage: SelectionRow[]
  additionsOnPage: SelectionRow[]
  pageFullySelected: boolean
  deselectPage: boolean
  pageSelectionChanges: SelectionRow[]
} {
  const selectedOnPage = available.filter(({ key }) => selected.has(key))
  const additionsOnPage = available
    .filter(({ key }) => !selected.has(key))
    .slice(0, Math.max(0, LITERATURE_RECORD_IMPORT_MAX_RECORDS - selected.size))
  const pageFullySelected = available.length > 0 && selectedOnPage.length === available.length
  const deselectPage = additionsOnPage.length === 0 && selectedOnPage.length > 0
  const pageSelectionChanges = deselectPage ? selectedOnPage : additionsOnPage
  return { selectedOnPage, additionsOnPage, pageFullySelected, deselectPage, pageSelectionChanges }
}

export function updateSourceSelection(
  current: Selection,
  rows: readonly SelectionRow[],
  checked: boolean
): Map<string, LiteratureItemInput> {
  const next = new Map(current)
  for (const { key, item } of rows) {
    if (!checked) next.delete(key)
    else if (next.size < LITERATURE_RECORD_IMPORT_MAX_RECORDS) next.set(key, item)
  }
  return next
}
