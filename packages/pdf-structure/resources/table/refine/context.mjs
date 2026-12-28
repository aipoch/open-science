// @ts-check
/* eslint-disable @typescript-eslint/explicit-function-return-type */
import { TableCrop } from '../crop/table-crop.mjs'

/** @typedef {ReturnType<typeof createTableRefineContext>} TableRefineContext */
export function createTableRefineContext(
  initialTable,
  pageItems,
  captions,
  notes,
  rules,
  observedRuns,
  adjacent,
  rulePaintBounds,
  nativeRecordContext,
  nativeFontRoleWitness
) {
  const tableCrop = new TableCrop(initialTable)
  const originalPageItems = pageItems
  return {
    tableCrop,
    originalPageItems,
    pageItems,
    captions,
    notes,
    rules,
    observedRuns,
    adjacent,
    rulePaintBounds,
    nativeRecordContext,
    nativeFontRoleWitness
  }
}
