import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { PrismaClient } from '@prisma/client'
import { afterEach, expect, it } from 'vitest'

import { createDatabaseAtReleasedManifest } from '../../../test/fixtures/application-database'
import { normalizeLiteratureSearchTextV1 } from '../../shared/literature-search-text'
import { createProjectDbClient } from '../projects/prisma-client'
import { migrateApplicationDatabase, MIGRATION_MANIFEST } from './migration-service'

let root: string | undefined
let client: PrismaClient | undefined

afterEach(async () => {
  await client?.$disconnect()
  if (root) await rm(root, { recursive: true, force: true })
})

it('backfills normalized collection search fields without changing source metadata', async () => {
  root = await mkdtemp(join(tmpdir(), 'literature-collection-search-migration-'))
  client = createProjectDbClient(root)
  const historicalManifest = MIGRATION_MANIFEST.filter(
    ({ id }) => id < '0062_literature_collection_search'
  )
  await createDatabaseAtReleasedManifest(client, historicalManifest)
  await client.$executeRaw`INSERT INTO "LiteratureCollection"
    (id, name, "nameKey", description, "createdAt", "updatedAt")
    VALUES ('collection', 'ＡＢＣ', 'ａｂｃ', 'Ｆｏｏ Ｂａｒ', 1700000000000, 1700000001000)`

  await expect(migrateApplicationDatabase(client)).resolves.toMatchObject({
    to: '0062_literature_collection_search',
    applied: ['0062_literature_collection_search']
  })
  await expect(
    client.literatureCollection.findUnique({
      where: { id: 'collection' },
      select: { name: true, description: true, normalizedName: true, normalizedDescription: true }
    })
  ).resolves.toEqual({
    name: 'ＡＢＣ',
    description: 'Ｆｏｏ Ｂａｒ',
    normalizedName: normalizeLiteratureSearchTextV1('ＡＢＣ'),
    normalizedDescription: normalizeLiteratureSearchTextV1('Ｆｏｏ Ｂａｒ')
  })
})
