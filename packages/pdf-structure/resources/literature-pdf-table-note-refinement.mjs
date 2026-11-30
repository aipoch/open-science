/* eslint-disable @typescript-eslint/explicit-function-return-type */
import { rebaseTableCrop } from './literature-pdf-table-geometry.mjs'
import {
  associateTableNotes,
  tableNoteOwnershipRect,
  recoverRepeatedRecordFooterNotes,
  recoverRuledDoseNoteCrop,
  recoverRuledDefinitionNoteCrop,
  retainUncertifiedSymbolicNoteGrid
} from './literature-pdf-table-notes.mjs'

// Caption distances and note ownership come from the first grid. Re-run the detector
// with its raw table only after every table on the page has received its notes.
export function refineTablesWithPageNotes(
  tables,
  { pageGeometry, rules, tokens, measuredRuns, repeatedRecordBlocks, scale, refinePageGrid }
) {
  const pageRules = rules.map((rect) => rect.map((value) => value / scale))
  const assigned = associateTableNotes(
    pageGeometry,
    tables.map(({ firstGrid, contentRect }) => ({
      rect: tableNoteOwnershipRect(firstGrid, contentRect, scale, tokens, measuredRuns)
    })),
    pageRules
  )
  const owners = tables.map((table, index) => ({
    ...table,
    notes: table.preferredNotes ?? assigned[index]
  }))
  const repeatedFooter = recoverRepeatedRecordFooterNotes(
    pageGeometry,
    repeatedRecordBlocks,
    pageRules
  )
  if (repeatedFooter) {
    const repeatedOwners = repeatedRecordBlocks.tables.map(({ id }) =>
      owners.find(({ firstGrid }) => firstGrid.id === id)
    )
    if (repeatedOwners.every((owner) => owner && !owner.notes.length))
      repeatedOwners[0].notes = repeatedFooter
  }
  const refined = owners.map(({ raw, firstGrid, notes }) => {
    if (!notes.length) return firstGrid
    const scaledNotes = notes.map((note) => ({
      ...note,
      rect: note.rect.map((value) => value * scale)
    }))
    const noteCrop =
      recoverRuledDoseNoteCrop(firstGrid, scaledNotes, rules) ??
      recoverRuledDefinitionNoteCrop(firstGrid, scaledNotes, rules)
    const withNotes = refinePageGrid(
      noteCrop ? rebaseTableCrop(raw, noteCrop) : raw,
      scaledNotes,
      firstGrid.id
    )
    return retainUncertifiedSymbolicNoteGrid(firstGrid, withNotes, notes)
  })
  return { refined, notes: owners.map((owner) => owner.notes) }
}
