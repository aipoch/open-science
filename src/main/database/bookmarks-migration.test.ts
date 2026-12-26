import { createDatabaseAtReleasedManifest } from '../../../test/fixtures/application-database'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, expect, it } from 'vitest'

import { createProjectDbClient } from '../projects/prisma-client'
import { migrateApplicationDatabase } from './migration-service'

let root: string | undefined
let client: ReturnType<typeof createProjectDbClient> | undefined

afterEach(async () => {
  await client?.$disconnect()
  if (root) await rm(root, { recursive: true, force: true })
})

it('installs the Bookmark table with durable ownership, JSON, and paging constraints', async () => {
  root = await mkdtemp(join(tmpdir(), 'bookmarks-migration-'))
  client = createProjectDbClient(root)
  await createDatabaseAtReleasedManifest(client)
  await client.$executeRawUnsafe('DROP TABLE "bookmarks"')
  await client.$executeRawUnsafe(
    'DELETE FROM "_open_science_migrations" WHERE id >= \'0041_bookmarks\''
  )

  await expect(
    migrateApplicationDatabase(client, { databasePath: join(root, 'open-science.db') })
  ).resolves.toMatchObject({
    applied: [
      '0041_bookmarks',
      '0042_classification_usage',
      '0043_pdf_annotations',
      '0044_literature_smart_collections',
      '0045_literature_smart_pause_run',
      '0046_journal_attributes',
      '0047_session_replay',
      '0048_pdf_annotation_sharing',
      '0049_pascalcase_table_names',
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

  const indexes = await client.$queryRawUnsafe<Array<{ name: string }>>(
    'PRAGMA index_list("Bookmark")'
  )
  expect(indexes.map(({ name }) => name)).toEqual(
    expect.arrayContaining([
      'Bookmark_projectId_sessionId_createdAt_id_idx',
      'Bookmark_projectId_sessionId_sourceKind_sourceId_idx'
    ])
  )
  await expect(migrateApplicationDatabase(client)).resolves.toMatchObject({ applied: [] })
  expect(await client.$queryRawUnsafe('PRAGMA foreign_key_check')).toEqual([])
})
