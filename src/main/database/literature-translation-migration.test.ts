import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { PrismaClient } from '@prisma/client'
import { afterEach, expect, it } from 'vitest'
import { createDatabaseAtReleasedManifest } from '../../../test/fixtures/application-database'
import { createProjectDbClient } from '../projects/prisma-client'
import { MIGRATION_MANIFEST, migrateApplicationDatabase } from './migration-service'

let root: string
let client: PrismaClient
afterEach(async () => {
  await client?.$disconnect()
  if (root) await rm(root, { recursive: true, force: true })
})
async function setup(): Promise<void> {
  root = await mkdtemp(join(tmpdir(), 'translation-migration-'))
  client = createProjectDbClient(root)
  await migrateApplicationDatabase(client)
}
it('upgrades the prior schema with empty unified tables and is idempotent', async () => {
  root = await mkdtemp(join(tmpdir(), 'translation-migration-'))
  client = createProjectDbClient(root)
  await createDatabaseAtReleasedManifest(
    client,
    MIGRATION_MANIFEST.filter(({ id }) => id < '0050_literature_translation')
  )
  await client.$executeRaw`INSERT INTO "LiteratureItem" (id, "itemType", title, "updatedAt")
    VALUES ('paper', 'journalArticle', 'Existing paper', CURRENT_TIMESTAMP)`
  const item = await client.literatureItem.findUnique({
    where: { id: 'paper' },
    omit: { readingStatus: true, normalizedPersonalNote: true }
  })
  expect(await migrateApplicationDatabase(client)).toMatchObject({
    applied: [
      '0050_literature_translation',
      '0051_literature_reading_status',
      '0052_literature_personal_note_search',
      '0053_literature_doi_identity',
      '0054_slurm_job_reliability',
      '0055_session_discussion_parent',
      '0056_compute_kubernetes_workspace',
      '0057_project_optimization_prompt',
      '0058_session_schedules',
      '0059_session_history',
      '0060_image_models',
      '0061_team_literature_links',
      '0062_literature_collection_search'
    ]
  })
  expect(await client.literatureItem.findUnique({ where: { id: 'paper' } })).toEqual({
    ...item,
    readingStatus: 'unread',
    normalizedPersonalNote: ''
  })
  expect(await client.pdfTranslation.count()).toBe(0)
  expect(
    await client.$queryRawUnsafe(
      "SELECT name FROM sqlite_schema WHERE type='table' AND name='PdfTranslationSource'"
    )
  ).toEqual([])
  expect(await client.pdfTranslationUsage.count()).toBe(0)
  expect(await migrateApplicationDatabase(client)).toMatchObject({ applied: [] })
})
it.each([
  ['unknown', 'a'.repeat(64)],
  ['unreleased development', '87436549f3dd31ca1b104d6c4430c68e8276b1b95b6a6e043aa30bad3ddb51c3']
])(
  'rejects a %s checksum without rewriting history or repairing tables',
  async (_kind, checksum) => {
    await setup()
    await client.$executeRawUnsafe('DROP TABLE "PdfTranslationUsage"')
    await client.$executeRawUnsafe(
      'UPDATE "_open_science_migrations" SET checksum = ? WHERE id = ?',
      checksum,
      '0050_literature_translation'
    )
    const before = await client.$queryRawUnsafe(
      'SELECT * FROM "_open_science_migrations" ORDER BY id'
    )
    await expect(migrateApplicationDatabase(client)).rejects.toMatchObject({
      code: 'database_history_invalid'
    })
    expect(
      await client.$queryRawUnsafe('SELECT * FROM "_open_science_migrations" ORDER BY id')
    ).toEqual(before)
    expect(
      await client.$queryRawUnsafe(
        "SELECT name FROM sqlite_schema WHERE name = 'PdfTranslationUsage'"
      )
    ).toEqual([])
  }
)
