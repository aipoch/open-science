import { Prisma } from '@prisma/client'
import { normalizeLiteratureSearchTextV1 as normalize } from '../../../shared/literature-search-text'

const literatureCollectionSearchMigration = {
  id: '0062_literature_collection_search',
  statements: [
    `ALTER TABLE "LiteratureCollection" ADD COLUMN "normalizedName" TEXT NOT NULL DEFAULT ''`,
    `ALTER TABLE "LiteratureCollection" ADD COLUMN "normalizedDescription" TEXT NOT NULL DEFAULT ''`
  ],
  verifiers: [
    { kind: 'column-exists', version: 1, table: 'LiteratureCollection', column: 'normalizedName' },
    {
      kind: 'column-exists',
      version: 1,
      table: 'LiteratureCollection',
      column: 'normalizedDescription'
    }
  ] as const
}

const backfillLiteratureCollectionSearch = async (
  client: Pick<Prisma.TransactionClient, '$queryRaw' | '$executeRaw'>
): Promise<void> => {
  let cursor: string | undefined
  for (;;) {
    const rows = await client.$queryRaw<
      { id: string; name: string; description: string }[]
    >(Prisma.sql`
      SELECT id, name, description FROM "LiteratureCollection"
      ${cursor === undefined ? Prisma.empty : Prisma.sql`WHERE id > ${cursor}`}
      ORDER BY id LIMIT 500`)
    if (!rows.length) break
    const values = rows.map((row) => ({
      id: row.id,
      name: normalize(row.name),
      description: normalize(row.description)
    }))
    await client.$executeRaw`UPDATE "LiteratureCollection" SET
      "normalizedName" = json_extract(data.value, '$.name'),
      "normalizedDescription" = json_extract(data.value, '$.description')
      FROM json_each(${JSON.stringify(values)}) AS data
      WHERE "LiteratureCollection".id = json_extract(data.value, '$.id')`
    cursor = rows.at(-1)!.id
  }
}

export { literatureCollectionSearchMigration, backfillLiteratureCollectionSearch }
