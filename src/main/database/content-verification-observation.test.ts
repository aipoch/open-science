import { createDatabaseAtReleasedManifest } from '../../../test/fixtures/application-database'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { PrismaClient } from '@prisma/client'
import { afterEach, expect, it } from 'vitest'
import { createProjectDbClient } from '../projects/prisma-client'
import { migrateApplicationDatabase } from './migration-service'

let root: string
let client: PrismaClient | undefined
afterEach(async () => {
  await client?.$disconnect()
  if (root) await rm(root, { recursive: true, force: true })
})
it('adds unknown verification observations without changing historical content or state', async () => {
  root = await mkdtemp(join(tmpdir(), 'content-observation-migration-'))
  client = createProjectDbClient(root)
  await createDatabaseAtReleasedManifest(client)
  await client.$executeRawUnsafe('ALTER TABLE "ContentBlob" DROP COLUMN "lastVerificationFailure"')
  await client.$executeRawUnsafe(
    'ALTER TABLE "ContentBlob" DROP COLUMN "lastVerificationAttemptAt"'
  )
  await client.$executeRawUnsafe('DROP TABLE "LiteratureMetadataCommitReceipt"')
  await client.$executeRawUnsafe(
    `DELETE FROM "_open_science_migrations" WHERE "id" >= '0036_content_verification_observation'`
  )
  await client.$executeRawUnsafe(
    `INSERT INTO "ContentBlob" ("id", "checksum", "storageKey", "sizeBytes", "state") VALUES ('old', ?, 'content/old', 10, 'available')`,
    'a'.repeat(64)
  )
  await expect(migrateApplicationDatabase(client)).resolves.toMatchObject({
    applied: [
      '0036_content_verification_observation',
      '0037_literature_inbox_integrity',
      '0038_literature_search_text',
      '0039_literature_metadata_commit_receipt',
      '0040_literature_collection_revision',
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
  expect(await client.contentBlob.findUnique({ where: { id: 'old' } })).toMatchObject({
    state: 'available',
    sizeBytes: 10n,
    storageKey: 'content/old',
    lastVerificationFailure: null,
    lastVerificationAttemptAt: null
  })
  await client.contentBlob.update({
    where: { id: 'old' },
    data: { lastVerificationFailure: 'missing', lastVerificationAttemptAt: new Date() }
  })
  await client.$disconnect()
  client = createProjectDbClient(root)
  await expect(migrateApplicationDatabase(client)).resolves.toMatchObject({ applied: [] })
  expect(await client.contentBlob.findUnique({ where: { id: 'old' } })).toMatchObject({
    state: 'available',
    lastVerificationFailure: 'missing'
  })
})
