import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { PrismaClient } from '@prisma/client'
import { afterEach, describe, expect, it } from 'vitest'

import { createProjectDbClient } from '../projects/prisma-client'
import { MIGRATION_MANIFEST, migrateApplicationDatabase } from './migration-service'
import { visionEvidenceMigration } from './migrations/0009-vision-evidence'
import { applySqliteMigrationOperations } from './sqlite-schema-migrations'

const createDatabaseAtMigration0026 = async (client: PrismaClient): Promise<void> => {
  const migration0027Index = MIGRATION_MANIFEST.findIndex(
    (migration) => migration.id === '0027_project_session_defaults'
  )
  const prefix = MIGRATION_MANIFEST.slice(0, migration0027Index)
  await client.$executeRawUnsafe('PRAGMA foreign_keys = OFF')
  for (const migration of prefix) {
    for (const statement of migration.statements) await client.$executeRawUnsafe(statement)
    if ('operations' in migration) {
      await client.$transaction((transaction) =>
        applySqliteMigrationOperations(transaction, migration.operations)
      )
    }
  }
  await client.$transaction((transaction) =>
    applySqliteMigrationOperations(transaction, visionEvidenceMigration.operations)
  )
  await client.$executeRawUnsafe('PRAGMA foreign_keys = ON')
  await client.$executeRawUnsafe(`CREATE TABLE "_open_science_migrations" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "checksum" TEXT NOT NULL,
    "appliedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "_open_science_migrations_checksum_check"
      CHECK (length("checksum") = 64 AND "checksum" NOT GLOB '*[^0-9a-f]*')
  )`)
  for (const migration of prefix) {
    await client.$executeRawUnsafe(
      `INSERT INTO "_open_science_migrations" ("id", "checksum") VALUES (?, ?)`,
      migration.id,
      migration.checksum
    )
  }
}

describe('Project Session defaults migration', () => {
  let storageRoot: string | undefined
  let client: ReturnType<typeof createProjectDbClient> | undefined

  afterEach(async () => {
    await client?.$disconnect()
    if (storageRoot) await rm(storageRoot, { recursive: true, force: true })
  })

  it('adds an empty JSON object for historical Projects without rewriting related tables', async () => {
    storageRoot = await mkdtemp(join(tmpdir(), 'open-science-project-defaults-migration-'))
    const databasePath = join(storageRoot, 'open-science.db')
    client = createProjectDbClient(storageRoot)
    await createDatabaseAtMigration0026(client)
    await client.$executeRawUnsafe(
      `INSERT INTO "Project" ("id", "name", "updatedAt") VALUES ('historical-project', 'Historical', CURRENT_TIMESTAMP)`
    )

    await expect(migrateApplicationDatabase(client, { databasePath })).resolves.toMatchObject({
      applied: [
        '0027_project_session_defaults',
        '0028_database_numeric_and_null_constraints',
        '0029_compute_host_execution_mode',
        '0030_literature_foundation',
        '0031_project_archive_revision',
        '0032_permission_approval_summary',
        '0033_compute_job_harvest_retry',
        '0034_background_result_delivery',
        '0035_literature_pdf_provenance',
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
      ],
      from: '0026_compute_job_remote_cleanup',
      to: '0062_literature_collection_search'
    })
    await expect(
      client.$queryRawUnsafe<Array<{ sessionDefaults: string }>>(
        `SELECT "sessionDefaults" FROM "Project" WHERE "id" = 'historical-project'`
      )
    ).resolves.toEqual([{ sessionDefaults: '{}' }])
    await expect(
      client.$queryRawUnsafe<Array<{ table: string }>>(`PRAGMA foreign_key_list("Session")`)
    ).resolves.toContainEqual(expect.objectContaining({ table: 'Project' }))
  })
})
