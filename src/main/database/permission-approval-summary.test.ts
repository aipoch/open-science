import { createDatabaseAtReleasedManifest } from '../../../test/fixtures/application-database'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { createProjectDbClient } from '../projects/prisma-client'
import { createPermissionGrantRegistry } from '../permission-grants/registry'
import {
  capabilityFromLegacyCategory,
  commandPrefixPermissionCategory
} from '../permission-grants/capability'
import { migrateApplicationDatabase } from './migration-service'

it('upgrades historical permissions without inferring descriptions or changing authority', async () => {
  const root = await mkdtemp(join(tmpdir(), 'permission-summary-migration-'))
  const client = createProjectDbClient(root)
  try {
    await createDatabaseAtReleasedManifest(client)
    const registry = await createPermissionGrantRegistry({ getClient: async () => client })
    const capability = capabilityFromLegacyCategory(
      commandPrefixPermissionCategory(['git', 'status'])!
    )!
    const grant = await registry.remember({ capability, scope: { kind: 'global' } })
    await client.$executeRawUnsafe('ALTER TABLE "PermissionGrant" DROP COLUMN "approvalSummary"')
    await client.$executeRawUnsafe('DROP TABLE IF EXISTS "LiteratureMetadataCommitReceipt"')
    await client.$executeRawUnsafe(
      "DELETE FROM \"_open_science_migrations\" WHERE id IN ('0032_permission_approval_summary', '0033_compute_job_harvest_retry', '0034_background_result_delivery', '0035_literature_pdf_provenance', '0036_content_verification_observation', '0037_literature_inbox_integrity', '0038_literature_search_text', '0039_literature_metadata_commit_receipt', '0040_literature_collection_revision', '0041_bookmarks', '0042_classification_usage', '0043_pdf_annotations', '0044_literature_smart_collections', '0045_literature_smart_pause_run', '0046_journal_attributes', '0047_session_replay', '0048_pdf_annotation_sharing')"
    )
    const before = await client.$queryRawUnsafe(
      'SELECT id, capabilityKind, capabilityKey, qualifierMode, qualifierValue, scopeKind, projectId, sessionId, fingerprint, revision, createdAt FROM "PermissionGrant"'
    )
    await expect(
      migrateApplicationDatabase(client, { databasePath: join(root, 'open-science.db') })
    ).resolves.toMatchObject({
      applied: [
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
      ]
    })
    const after = await client.$queryRawUnsafe<Array<Record<string, unknown>>>(
      'SELECT * FROM "PermissionGrant"'
    )
    expect(
      after.map(({ approvalSummary, ...row }) => {
        expect(approvalSummary).toBeNull()
        return row
      })
    ).toEqual(before)
    const reopened = await createPermissionGrantRegistry({ getClient: async () => client })
    expect((await reopened.resolve(capability, {}))?.grant.id).toBe(grant.id)
    // Remembering an existing grant must not silently backfill or reapprove it.
    expect(await reopened.remember({ capability, scope: { kind: 'global' } })).not.toHaveProperty(
      'approvalSummary'
    )
    expect(await client.$queryRawUnsafe('PRAGMA foreign_key_check')).toEqual([])
    await expect(migrateApplicationDatabase(client)).resolves.toMatchObject({ applied: [] })
  } finally {
    await client.$disconnect()
    await rm(root, { recursive: true, force: true })
  }
})
