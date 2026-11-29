/* eslint-disable @typescript-eslint/explicit-function-return-type */
import { rebaseTableCrop } from './literature-pdf-table-geometry.mjs'

export class TableCrop {
  #table

  constructor(table) {
    this.#table = table
  }

  get table() {
    return this.#table
  }

  adopt(recovered) {
    if (recovered != null) this.#table = recovered
  }

  replaceDetectorObjects(label, replacements, columnCount) {
    const { structure } = this.#table
    this.#table = {
      ...this.#table,
      ...(columnCount === undefined ? {} : { columnCount }),
      structure: {
        ...structure,
        objects: [...structure.objects.filter((object) => object.label !== label), ...replacements]
      }
    }
  }

  rebase(rect, expandModelBounds = false) {
    this.#table = rebaseTableCrop(this.table, rect, expandModelBounds)
  }

  acceptRecords(records) {
    if (records) this.rebase(records.cropRect)
    return records
  }

  acceptOptionalCrop(records) {
    if (records?.cropRect) this.rebase(records.cropRect)
    return records
  }
}
