import { Prisma } from '@prisma/client'
import { pdfAnnotationSearchProjection } from '../../../shared/pdf-annotations'

const pdfAnnotationNoteSearchMigration = {
  id: '0061_pdf_annotation_note_search',
  statements: [
    `ALTER TABLE "PdfAnnotation" ADD COLUMN "normalizedNote" TEXT NOT NULL DEFAULT ''`,
    `ALTER TABLE "PdfAnnotation" ADD COLUMN "normalizedQuote" TEXT NOT NULL DEFAULT ''`
  ],
  operations: [] as const,
  verifiers: [
    {
      kind: 'column-exists',
      version: 1,
      table: 'PdfAnnotation',
      column: 'normalizedNote'
    },
    {
      kind: 'column-exists',
      version: 1,
      table: 'PdfAnnotation',
      column: 'normalizedQuote'
    }
  ] as const
}

// Derive the persisted search projection from the original note and selector without changing
// either source column. Run inside the migration transaction and read in bounded batches.
const backfillPdfAnnotationNoteSearch = async (
  client: Pick<Prisma.TransactionClient, '$queryRaw' | '$executeRaw'>
): Promise<void> => {
  let cursor: string | undefined
  for (;;) {
    const rows = await client.$queryRaw<{ id: string; note: string; selectorJson: string }[]>(
      Prisma.sql`
      SELECT id, note, "selectorJson" FROM "PdfAnnotation"
      ${cursor === undefined ? Prisma.empty : Prisma.sql`WHERE id > ${cursor}`}
      ORDER BY id LIMIT 500`
    )
    if (!rows.length) break
    const values = rows.map((row) => ({
      id: row.id,
      ...pdfAnnotationSearchProjection(
        row.note,
        (JSON.parse(row.selectorJson) as { selector?: unknown }).selector
      )
    }))
    await client.$executeRaw`UPDATE "PdfAnnotation" SET
      "normalizedNote" = json_extract(data.value, '$.normalizedNote'),
      "normalizedQuote" = json_extract(data.value, '$.normalizedQuote')
      FROM json_each(${JSON.stringify(values)}) AS data
      WHERE "PdfAnnotation".id = json_extract(data.value, '$.id')`
    cursor = rows.at(-1)!.id
  }
}

export { pdfAnnotationNoteSearchMigration, backfillPdfAnnotationNoteSearch }
