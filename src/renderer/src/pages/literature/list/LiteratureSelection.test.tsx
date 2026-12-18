// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it } from 'vitest'
import { LiteratureSelectPageCheckbox, LiteratureSelectionCheckbox } from './LiteratureSelection'
import { LiteratureRowNumbers } from './literature-row-numbers'
import { createLiteratureSelectionStore, isLiteratureItemSelected } from './literature-selection'

afterEach(cleanup)

it.each([
  { mode: 'page', excluded: ['b'] },
  { mode: 'matching', excluded: ['b'] },
  { mode: 'matching', excluded: ['b', 'c'] },
  { mode: 'matching', excluded: ['a', 'b', 'c', 'd'] }
])('rechecks the page in $mode mode after excluding $excluded', ({ mode, excluded }) => {
  const store = createLiteratureSelectionStore()
  const ids = ['a', 'b', 'c', 'd']
  if (mode === 'matching') {
    store.selectAllMatching()
    store.toggle('excluded-elsewhere')
  } else store.replace(ids)
  render(
    <LiteratureRowNumbers.Provider value={new Map(ids.map((id, index) => [id, index + 1]))}>
      <LiteratureSelectPageCheckbox itemIds={ids} label="Select page" store={store} />
      {ids.map((id) => (
        <LiteratureSelectionCheckbox key={id} itemId={id} label={id} store={store} />
      ))}
    </LiteratureRowNumbers.Provider>
  )
  const header = screen.getByLabelText<HTMLInputElement>('Select page')
  const row = (id: string): HTMLInputElement => screen.getByLabelText(id)
  expect(header.checked).toBe(true)
  fireEvent.click(row(excluded[0]))
  if (excluded.length > 1) fireEvent.click(row(excluded.at(-1)!), { shiftKey: true })
  expect(ids.filter((id) => !row(id).checked)).toEqual(excluded)
  expect(header.checked).toBe(false)
  expect(header.indeterminate).toBe(excluded.length < ids.length)

  fireEvent.click(header)
  expect(header.checked).toBe(true)
  expect(header.indeterminate).toBe(false)
  expect(ids.every((id) => row(id).checked)).toBe(true)
  expect(isLiteratureItemSelected(store.getSnapshot(), 'elsewhere')).toBe(mode === 'matching')
  expect(isLiteratureItemSelected(store.getSnapshot(), 'excluded-elsewhere')).toBe(false)

  fireEvent.click(header)
  expect(ids.some((id) => row(id).checked)).toBe(false)
  expect(isLiteratureItemSelected(store.getSnapshot(), 'elsewhere')).toBe(false)
})
