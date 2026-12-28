import { expect, it } from 'vitest'
import { literatureItemInputSchema } from '@aipoch/literature-library/item'
import {
  canToggleSourceRow,
  getPageSelection,
  updateSourceSelection
} from './literature-source-selection'

it('caps selection at 1000 across pages and reuses slots freed by page and single deselection', () => {
  const article = literatureItemInputSchema.parse({ itemType: 'journalArticle', title: 'Paper' })
  const rows = Array.from({ length: 1002 }, (_, i) => ({
    key: String(i + 1),
    item: { ...article, title: `Paper ${i + 1}` }
  }))
  let selected = updateSourceSelection(new Map(), rows.slice(0, 998), true)
  const lastPage = rows.slice(998)
  const partial = getPageSelection(lastPage, selected)
  expect(partial.pageSelectionChanges).toEqual(lastPage.slice(0, 2))
  selected = updateSourceSelection(selected, partial.pageSelectionChanges, !partial.deselectPage)
  expect(selected.size).toBe(1000)
  expect(canToggleSourceRow(selected, rows[999].key)).toBe(true)
  expect(canToggleSourceRow(selected, rows[1000].key)).toBe(false)
  expect(getPageSelection(lastPage.slice(2), selected).pageSelectionChanges).toEqual([])
  expect(updateSourceSelection(selected, lastPage.slice(2), true)).toEqual(selected)

  const clear = getPageSelection(lastPage, selected)
  expect(clear.pageFullySelected).toBe(false)
  expect(clear.deselectPage).toBe(true)
  expect(clear.pageSelectionChanges).toEqual(lastPage.slice(0, 2))
  selected = updateSourceSelection(selected, clear.pageSelectionChanges, false)
  expect(selected.size).toBe(998)

  selected = updateSourceSelection(selected, lastPage.slice(0, 2), true)
  selected = updateSourceSelection(selected, [rows[999]], false)
  const refill = getPageSelection(lastPage.slice(2), selected)
  expect(refill.pageSelectionChanges).toEqual([rows[1000]])
  selected = updateSourceSelection(selected, refill.pageSelectionChanges, true)
  selected = updateSourceSelection(selected, [rows[1000]], false)
  selected = updateSourceSelection(selected, [rows[1001]], true)
  expect([...selected.values()]).toEqual([...rows.slice(0, 999), rows[1001]].map((row) => row.item))
})
