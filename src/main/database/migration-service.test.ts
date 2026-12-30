import { access, copyFile, mkdir, mkdtemp, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createDatabaseAtReleasedManifest } from '../../../test/fixtures/application-database'

import { PrismaClient } from '@prisma/client'
import { setTimeout as delay } from 'node:timers/promises'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { migrationSqlExecutor } from './migration-sql-executor'
import { grantedLocalRootsMigration } from './migrations/0003-granted-local-roots'

import { literatureCandidateInputSchema } from '@aipoch/literature-library/contracts'
import { LiteratureCatalog } from '../literature/catalog'
import {
  createProjectDbClient,
  disconnectProjectDbClient,
  getProjectDbClient
} from '../projects/prisma-client'
import { adaptMigrationOperationsForCurrentSchema } from './legacy-baseline-adapter'
import {
  BASELINE_CHECKSUM,
  MIGRATION_MANIFEST,
  PROJECT_AGENT_CONTEXT_CHECKSUM,
  checksumMigrationPayload,
  classifyDatabaseFailure,
  migrateApplicationDatabase,
  migrateApplicationDatabaseWithManifest,
  verifyCurrentApplicationSchema,
  type MigrationManifestEntry
} from './migration-service'
import { RUNTIME_SCHEMA_TABLE_DDL_BY_NAME } from './migrations/0001-runtime-schema-baseline'
import { databaseJsonConstraintsMigration } from './migrations/0008-database-json-constraints'

const futureTestMigration = (): MigrationManifestEntry => {
  const id = '9997_test_suffix'
  const statements = [`UPDATE "Project" SET "name" = "name" WHERE 0`] as const
  const verifiers = [{ kind: 'table-exists', version: 1, table: 'Project' }] as const
  return {
    id,
    statements,
    verifiers,
    checksum: checksumMigrationPayload(id, statements, verifiers),
    backupOnApply: 'none',
    backupRetention: 'retain'
  }
}

// Keep historical fixtures anchored to migration identities instead of a moving manifest tail.
const manifestBefore = (id: string): readonly MigrationManifestEntry[] => {
  const index = MIGRATION_MANIFEST.findIndex((migration) => migration.id === id)
  if (index < 0) throw new Error(`Migration ${id} is unavailable.`)
  return MIGRATION_MANIFEST.slice(0, index)
}

// Hosted Windows runners rebuild tables and copy SQLite backups under disk
// contention. The Windows full-test workflow default is 60s; rollback suites
// finish later without hanging.
const WINDOWS_SQLITE_TEST_TIMEOUT_MS = 120_000

const LEGACY_DRAFT_MANAGED_FILE_VERSION_FOUNDATION_ID = '0009_managed_file_version_foundation'
const LEGACY_DRAFT_MANAGED_FILE_VERSION_FOUNDATION_CHECKSUM =
  '54d50c127428b47efcea83e18c30f1dd7b94bfe7f37a3b2aae29a1a7ac43a1f8'

const legacyDraftMigrationManifest = (): readonly MigrationManifestEntry[] => {
  const managedIndex = MIGRATION_MANIFEST.findIndex(
    ({ id }) => id === '0025_managed_file_version_foundation'
  )
  const upstreamSuffixIndex = MIGRATION_MANIFEST.findIndex(
    ({ id }) => id === '0009_vision_evidence'
  )
  const sessionProjectionIndex = MIGRATION_MANIFEST.findIndex(
    ({ id }) => id === '0013_session_projection'
  )
  const managedMigration = MIGRATION_MANIFEST[managedIndex]
  if (
    managedIndex < 0 ||
    upstreamSuffixIndex < 0 ||
    sessionProjectionIndex < 0 ||
    !managedMigration
  ) {
    throw new Error('Managed migration test fixture is unavailable.')
  }
  return [
    ...MIGRATION_MANIFEST.slice(0, upstreamSuffixIndex),
    {
      ...managedMigration,
      id: LEGACY_DRAFT_MANAGED_FILE_VERSION_FOUNDATION_ID,
      checksum: LEGACY_DRAFT_MANAGED_FILE_VERSION_FOUNDATION_CHECKSUM
    },
    ...MIGRATION_MANIFEST.slice(upstreamSuffixIndex, sessionProjectionIndex)
  ]
}

const createDatabaseAtMigration0005 = async (client: PrismaClient): Promise<void> => {
  const migration0006Index = MIGRATION_MANIFEST.findIndex(
    (migration) => migration.id === '0006_database_domain_constraints'
  )
  const prefix = MIGRATION_MANIFEST.slice(0, migration0006Index)
  for (const migration of prefix) {
    if ('operations' in migration && migration.operations.length > 0) {
      throw new Error(`Unexpected operation in ${migration.id} test prefix.`)
    }
    for (const statement of migration.statements) await client.$executeRawUnsafe(statement)
  }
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

const removeComputePasswordAuthSchema = async (client: PrismaClient): Promise<void> => {
  await client.$executeRawUnsafe('DROP TABLE "ComputeCredential"')
  await client.$executeRawUnsafe('DROP TABLE "ComputeAuthOperation"')
  await client.$executeRawUnsafe('DROP TABLE "ComputeHost"')
  await client.$executeRawUnsafe(`CREATE TABLE "ComputeHost" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "providerId" TEXT NOT NULL,
    "displayName" TEXT NOT NULL,
    "shape" TEXT NOT NULL DEFAULT 'direct_ssh',
    "sshAlias" TEXT NOT NULL,
    "sshOverrides" TEXT,
    "scratchRoot" TEXT,
    "scratchPinned" BOOLEAN NOT NULL DEFAULT false,
    "concurrencyLimit" INTEGER,
    "probeResult" TEXT,
    "detailsDoc" TEXT NOT NULL DEFAULT '',
    "detailsUpdatedAt" DATETIME,
    "detailsUpdatedBy" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL
  )`)
  await client.$executeRawUnsafe(
    'CREATE UNIQUE INDEX "ComputeHost_providerId_key" ON "ComputeHost"("providerId")'
  )
}

const removeComputeAnalysisSchema = async (
  client: PrismaClient,
  dropAnalysisColumns: boolean
): Promise<void> => {
  const computeHostColumns = await client.$queryRawUnsafe<Array<{ name: string }>>(
    `PRAGMA table_info('ComputeHost')`
  )
  if (computeHostColumns.some(({ name }) => name === 'executionMode')) {
    await client.$executeRawUnsafe('ALTER TABLE "ComputeHost" DROP COLUMN "executionMode"')
  }
  const [{ sql }] = await client.$queryRawUnsafe<Array<{ sql: string }>>(
    `SELECT "sql" FROM "sqlite_schema" WHERE "type" = 'table' AND "name" = 'ComputeJob'`
  )
  const removedLines = [
    '"remoteCleanupDisposition" TEXT',
    'CONSTRAINT "ComputeJob_remoteCleanupDisposition_check"',
    'CONSTRAINT "ComputeJob_analysisState_check"',
    'CONSTRAINT "ComputeJob_analysisBundle_check"',
    'CONSTRAINT "ComputeJob_analysisConsumption_check"',
    ...(dropAnalysisColumns
      ? ['"analysisState" TEXT', '"analysisMessageId" TEXT', '"analysisUpdatedAt" DATETIME']
      : [])
  ]
  const legacyDdl = sql
    .replace(/,\s*"executionMode" TEXT NOT NULL DEFAULT 'direct_ssh'/u, '')
    .split('\n')
    .filter((line) => removedLines.every((removed) => !line.includes(removed)))
    .join('\n')
    .replace(/CREATE TABLE (?:IF NOT EXISTS )?"ComputeJob"/u, 'CREATE TABLE "__legacy_ComputeJob"')
  const columns = await client.$queryRawUnsafe<Array<{ name: string }>>(
    `PRAGMA table_info('ComputeJob')`
  )
  const copiedColumns = columns
    .map(({ name }) => name)
    .filter(
      (name) =>
        name !== 'executionMode' &&
        name !== 'remoteCleanupDisposition' &&
        (!dropAnalysisColumns ||
          !['analysisState', 'analysisMessageId', 'analysisUpdatedAt'].includes(name))
    )
    .map((name) => `"${name}"`)
    .join(', ')

  await client.$executeRawUnsafe(legacyDdl)
  await client.$executeRawUnsafe(
    `INSERT INTO "__legacy_ComputeJob" (${copiedColumns}) SELECT ${copiedColumns} FROM "ComputeJob"`
  )
  await client.$executeRawUnsafe('DROP TABLE "ComputeJob"')
  await client.$executeRawUnsafe('ALTER TABLE "__legacy_ComputeJob" RENAME TO "ComputeJob"')
  await client.$executeRawUnsafe(
    'CREATE INDEX "ComputeJob_providerId_idx" ON "ComputeJob"("providerId")'
  )
  await client.$executeRawUnsafe(
    'CREATE INDEX "ComputeJob_sessionId_idx" ON "ComputeJob"("sessionId")'
  )
  await client.$executeRawUnsafe('CREATE INDEX "ComputeJob_status_idx" ON "ComputeJob"("status")')
}

const removeLiteratureFoundationSchema = async (client: PrismaClient): Promise<void> => {
  await client.$executeRawUnsafe('DROP TABLE "LiteratureInboxPdf"')
  await client.$executeRawUnsafe(
    'DELETE FROM "_open_science_migrations" WHERE id >= \'0030_literature_foundation\''
  )
  for (const table of [
    'ArtifactLiteratureManifest',
    'ProjectLiterature',
    'LiteratureCollectionItem',
    'LiteratureCollection',
    'LiteratureSourceRecord',
    'LiteratureInboxCandidate',
    'LiteratureIdentifier',
    'LiteratureItemCreator',
    'LiteratureCreator',
    'LiteratureAttachmentVersion',
    'LiteratureAttachment',
    'LiteratureItem'
  ]) {
    await client.$executeRawUnsafe(`DROP TABLE "${table}"`)
  }
  await client.$executeRawUnsafe('DROP INDEX "UploadVersion_contentBlobId_idx"')
  await client.$executeRawUnsafe('DROP INDEX "ArtifactVersion_contentBlobId_idx"')
  await client.$executeRawUnsafe('ALTER TABLE "UploadVersion" DROP COLUMN "contentBlobId"')
  await client.$executeRawUnsafe('ALTER TABLE "ArtifactVersion" DROP COLUMN "contentBlobId"')
  await client.$executeRawUnsafe('DROP TABLE "ContentBlob"')
}

const LEGACY_PERMISSION_GRANT_TABLE_DDL = `CREATE TABLE "PermissionGrant" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "capabilityKind" TEXT NOT NULL,
    "capabilityKey" TEXT NOT NULL,
    "qualifierMode" TEXT NOT NULL DEFAULT 'none',
    "qualifierValue" TEXT,
    "scopeKind" TEXT NOT NULL,
    "projectId" TEXT,
    "sessionId" TEXT,
    "fingerprint" TEXT NOT NULL,
    "revision" INTEGER NOT NULL DEFAULT 1,
    "createdAt" DATETIME,
    CONSTRAINT "PermissionGrant_capabilityKind_check" CHECK ("capabilityKind" IN ('customize_mutation', 'mcp_tool', 'execution', 'file_operation', 'skill_operation', 'builtin_tool')),
    CONSTRAINT "PermissionGrant_capabilityKey_check" CHECK (length(trim("capabilityKey")) > 0),
    CONSTRAINT "PermissionGrant_qualifier_check" CHECK (
      ("qualifierMode" IN ('none', 'any') AND "qualifierValue" IS NULL) OR
      ("qualifierMode" IN ('category', 'exact') AND "qualifierValue" IS NOT NULL AND length(trim("qualifierValue")) > 0)
    ),
    CONSTRAINT "PermissionGrant_scope_check" CHECK (
      ("scopeKind" = 'global' AND "projectId" IS NULL AND "sessionId" IS NULL) OR
      ("scopeKind" = 'project' AND "projectId" IS NOT NULL AND "sessionId" IS NULL) OR
      ("scopeKind" = 'session' AND "projectId" IS NOT NULL AND "sessionId" IS NOT NULL)
    ),
    CONSTRAINT "PermissionGrant_revision_check" CHECK ("revision" >= 1),
    CONSTRAINT "PermissionGrant_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "Project" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);`

const LEGACY_ARTIFACT_VERSION_INPUT_TABLE_DDL = `CREATE TABLE "ArtifactVersionInput" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "artifactVersionId" TEXT NOT NULL,
    "ordinal" INTEGER NOT NULL,
    "inputFileVersionId" TEXT NOT NULL,
    "sourceKind" TEXT NOT NULL,
    "sourceFileId" TEXT NOT NULL,
    "sourceArtifactVersionId" TEXT,
    "sourceUploadVersionId" TEXT,
    "sourceVersionNumber" INTEGER,
    "sourceCreatedAt" DATETIME,
    "sourceProjectId" TEXT NOT NULL,
    "sourceSessionId" TEXT NOT NULL,
    "filename" TEXT NOT NULL,
    "contentType" TEXT,
    "sizeBytes" BIGINT NOT NULL,
    "checksum" TEXT NOT NULL,
    "storageKey" TEXT NOT NULL,
    "strongestAssociation" TEXT NOT NULL,
    CONSTRAINT "ArtifactVersionInput_sourceKind_check" CHECK ("sourceKind" IN ('artifact-version', 'upload-version')),
    CONSTRAINT "ArtifactVersionInput_sourceIdentity_check" CHECK (
      ("sourceKind" = 'artifact-version' AND "sourceArtifactVersionId" IS NOT NULL AND "sourceUploadVersionId" IS NULL AND "inputFileVersionId" = "sourceArtifactVersionId") OR
      ("sourceKind" = 'upload-version' AND "sourceUploadVersionId" IS NOT NULL AND "sourceArtifactVersionId" IS NULL AND "inputFileVersionId" = "sourceUploadVersionId")
    ),
    CONSTRAINT "ArtifactVersionInput_artifactVersionId_fkey" FOREIGN KEY ("artifactVersionId") REFERENCES "ArtifactVersion" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "ArtifactVersionInput_sourceArtifactVersionId_fkey" FOREIGN KEY ("sourceArtifactVersionId") REFERENCES "ArtifactVersion" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "ArtifactVersionInput_sourceUploadVersionId_fkey" FOREIGN KEY ("sourceUploadVersionId") REFERENCES "UploadVersion" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "ArtifactVersionInput_sourceProjectId_sourceSessionId_fkey" FOREIGN KEY ("sourceProjectId", "sourceSessionId") REFERENCES "FileOriginSession" ("projectId", "sessionId") ON DELETE RESTRICT ON UPDATE CASCADE
);`

describe('application database migrations', () => {
  let storageRoot: string | undefined
  let client: PrismaClient | undefined

  afterEach(async () => {
    vi.restoreAllMocks()
    await client?.$disconnect()
    if (storageRoot) await rm(storageRoot, { force: true, recursive: true })
  })

  it(
    'adds journal storage to the previous release without changing historical references',
    async () => {
      const journalMigrations: readonly MigrationManifestEntry[] = MIGRATION_MANIFEST.filter(
        ({ id }) => /journal/i.test(id)
      )
      expect(journalMigrations.map(({ id }) => id)).toEqual(['0046_journal_attributes'])
      expect(journalMigrations[0].operations ?? []).toEqual([])
      expect(
        journalMigrations[0].statements.every((statement) =>
          /^CREATE (?:TABLE|(?:UNIQUE )?INDEX)\b/.test(statement.trim())
        )
      ).toBe(true)
      storageRoot = await mkdtemp(join(tmpdir(), 'journal-schema-upgrade-'))
      client = createProjectDbClient(storageRoot)
      await createDatabaseAtReleasedManifest(client)
      await client.$executeRawUnsafe('DROP TABLE "JournalItemBinding"')
      await client.$executeRawUnsafe('DROP TABLE "JournalDatasetEntry"')
      await client.$executeRawUnsafe('DROP TABLE "JournalDataset"')
      await client.$executeRawUnsafe('DROP TABLE "Journal"')
      await client.$executeRawUnsafe(
        `DELETE FROM "_open_science_migrations" WHERE id IN ('0046_journal_attributes', '0047_session_replay', '0048_pdf_annotation_sharing')`
      )
      await client.$executeRaw`INSERT INTO "LiteratureItem"
      (id, "itemType", title, "containerTitle", "updatedAt")
      VALUES ('synthetic-history', 'journalArticle', 'Independent migration fixture',
        'Imaginary Planetary Review', CURRENT_TIMESTAMP)`
      const before = await client.literatureItem.findMany({
        omit: { readingStatus: true, normalizedPersonalNote: true }
      })
      await expect(migrateApplicationDatabase(client)).resolves.toMatchObject({
        applied: [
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
      expect(
        await client.literatureItem.findMany({
          omit: { readingStatus: true, normalizedPersonalNote: true }
        })
      ).toEqual(before)
      expect(await client.$queryRawUnsafe('SELECT * FROM "Journal"')).toEqual([])
      expect(await client.$queryRawUnsafe('SELECT * FROM "JournalDataset"')).toEqual([])
      expect(await client.$queryRawUnsafe('PRAGMA foreign_key_check')).toEqual([])
      await expect(migrateApplicationDatabase(client)).resolves.toMatchObject({ applied: [] })
    },
    WINDOWS_SQLITE_TEST_TIMEOUT_MS
  )

  it('adds empty metadata commit receipts without inventing proof for historical references', async () => {
    storageRoot = await mkdtemp(join(tmpdir(), 'literature-receipt-upgrade-'))
    client = createProjectDbClient(storageRoot)
    await createDatabaseAtReleasedManifest(client)
    await client.$executeRaw`INSERT INTO "LiteratureItem"
      (id, "itemType", title, "containerTitle", "metadataRevision", "updatedAt")
      VALUES ('historical-reference', 'journalArticle', 'Historical paper',
        'Already populated', 7, CURRENT_TIMESTAMP)`
    const before = await client.literatureItem.findMany({
      omit: { readingStatus: true, normalizedPersonalNote: true }
    })
    await client.$executeRawUnsafe('DROP TABLE "JournalItemBinding"')
    await client.$executeRawUnsafe('DROP TABLE "JournalDatasetEntry"')
    await client.$executeRawUnsafe('DROP TABLE "JournalDataset"')
    await client.$executeRawUnsafe('DROP TABLE "Journal"')
    await client.$executeRawUnsafe('DROP TABLE "LiteratureMetadataCommitReceipt"')
    await client.$executeRawUnsafe(
      `DELETE FROM "_open_science_migrations" WHERE id IN ('0039_literature_metadata_commit_receipt', '0040_literature_collection_revision', '0041_bookmarks', '0042_classification_usage', '0043_pdf_annotations', '0044_literature_smart_collections', '0045_literature_smart_pause_run', '0046_journal_attributes', '0047_session_replay', '0048_pdf_annotation_sharing')`
    )
    const ledger = await client.$queryRawUnsafe(
      'SELECT * FROM "_open_science_migrations" ORDER BY id'
    )
    await expect(migrateApplicationDatabase(client)).resolves.toMatchObject({
      from: '0038_literature_search_text',
      to: '0062_literature_collection_search',
      applied: [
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
    expect(await client.literatureMetadataCommitReceipt.count()).toBe(0)
    expect(
      await client.literatureItem.findMany({
        omit: { readingStatus: true, normalizedPersonalNote: true }
      })
    ).toEqual(before)
    expect(
      await client.$queryRawUnsafe(
        `SELECT * FROM "_open_science_migrations" WHERE id NOT IN ('0039_literature_metadata_commit_receipt', '0040_literature_collection_revision', '0041_bookmarks', '0042_classification_usage', '0043_pdf_annotations', '0044_literature_smart_collections', '0045_literature_smart_pause_run', '0046_journal_attributes', '0047_session_replay', '0048_pdf_annotation_sharing', '0049_pascalcase_table_names', '0050_literature_translation', '0051_literature_reading_status', '0052_literature_personal_note_search', '0053_literature_doi_identity', '0054_slurm_job_reliability', '0055_session_discussion_parent', '0056_compute_kubernetes_workspace', '0057_project_optimization_prompt', '0058_session_schedules', '0059_session_history', '0060_image_models', '0061_team_literature_links', '0062_literature_collection_search') ORDER BY id`
      )
    ).toEqual(ledger)
    await expect(migrateApplicationDatabase(client)).resolves.toMatchObject({ applied: [] })
  })

  it('upgrades existing attachment and pending Inbox PDF rows without inventing provenance', async () => {
    storageRoot = await mkdtemp(join(tmpdir(), 'literature-provenance-upgrade-'))
    client = createProjectDbClient(storageRoot)
    // Start from the released target shape, excluding this additive suffix. Replaying raw
    // historical rebuild SQL would bypass the runtime's existing foreign-key adapters.
    await createDatabaseAtReleasedManifest(client)
    await client.$executeRawUnsafe(
      'ALTER TABLE "LiteratureAttachmentVersion" DROP COLUMN "provenanceJson"'
    )
    await client.$executeRawUnsafe('ALTER TABLE "LiteratureInboxPdf" DROP COLUMN "provenanceJson"')
    await client.$executeRawUnsafe(
      'ALTER TABLE "ContentBlob" DROP COLUMN "lastVerificationFailure"'
    )
    await client.$executeRawUnsafe(
      'ALTER TABLE "ContentBlob" DROP COLUMN "lastVerificationAttemptAt"'
    )
    await client.$executeRawUnsafe('DROP TABLE IF EXISTS "LiteratureMetadataCommitReceipt"')
    await client.$executeRawUnsafe(
      `DELETE FROM "_open_science_migrations" WHERE "id" >= '0035_literature_pdf_provenance'`
    )
    const checksum = 'a'.repeat(64)
    const oldCandidate = literatureCandidateInputSchema.parse({
      item: { itemType: 'journalArticle', title: 'Historical Inbox paper' },
      source: { provider: 'crossref', rawMetadata: {} },
      origin: { kind: 'agent' }
    })
    await client.$executeRawUnsafe(
      `INSERT INTO "ContentBlob" ("id", "storageKey", "checksum", "sizeBytes", "contentType", "state") VALUES ('old-blob', 'content/old', ?, 10, 'application/pdf', 'available')`,
      checksum
    )
    await client.$executeRawUnsafe(
      `INSERT INTO "LiteratureItem" ("id", "itemType", "title", "updatedAt") VALUES ('old-item', 'journalArticle', 'Historical paper', CURRENT_TIMESTAMP)`
    )
    await client.$executeRawUnsafe(
      `INSERT INTO "LiteratureAttachment" ("id", "itemId", "updatedAt") VALUES ('old-attachment', 'old-item', CURRENT_TIMESTAMP)`
    )
    await client.$executeRawUnsafe(
      `INSERT INTO "LiteratureAttachmentVersion" ("id", "attachmentId", "contentBlobId", "versionNumber", "filename", "contentType", "sizeBytes", "checksum", "pageCount") VALUES ('old-version', 'old-attachment', 'old-blob', 1, 'old.pdf', 'application/pdf', 10, ?, 2)`,
      checksum
    )
    await client.$executeRawUnsafe(
      `INSERT INTO "LiteratureInboxCandidate" ("id", "dedupeKey", "itemType", "title", "candidateJson", "metadataChecksum", "origin", "updatedAt") VALUES ('old-candidate', 'old-key', 'journalArticle', 'Historical Inbox paper', ?, ?, 'agent', CURRENT_TIMESTAMP)`,
      JSON.stringify(oldCandidate),
      checksum
    )
    await client.$executeRawUnsafe(
      `INSERT INTO "LiteratureInboxPdf" ("id", "candidateId", "contentBlobId", "filename", "sizeBytes", "checksum", "pageCount", "sourceUrl") VALUES ('old-pdf', 'old-candidate', 'old-blob', 'old.pdf', 10, ?, 2, 'https://example.test/old')`,
      checksum
    )
    await migrateApplicationDatabase(client)
    await migrateApplicationDatabase(client)
    expect(
      await client.literatureAttachmentVersion.findUniqueOrThrow({ where: { id: 'old-version' } })
    ).toMatchObject({ checksum, pageCount: 2, provenanceJson: null })
    expect(
      await client.literatureInboxPdf.findUniqueOrThrow({ where: { id: 'old-pdf' } })
    ).toMatchObject({ sourceUrl: 'https://example.test/old', provenanceJson: null })
    const catalog = new LiteratureCatalog(async () => client!)
    expect((await catalog.get('old-item'))!.attachments[0].versions[0].provenance).toBeUndefined()
    const accepted = await catalog.transact({
      kind: 'accept-candidate',
      candidateId: 'old-candidate'
    })
    expect((await catalog.get(accepted.id))!.attachments[0].versions[0]).toMatchObject({
      filename: 'old.pdf',
      pageCount: 2,
      provenance: undefined
    })
  })

  it.each([
    {
      name: 'missing Prisma engine',
      error: Object.assign(new Error('Could not load libquery_engine: ENOENT'), {
        name: 'PrismaClientInitializationError',
        code: 'ENOENT'
      }),
      phase: 'open' as const,
      expected: { code: 'database_runtime_unavailable', retryable: false }
    },
    {
      name: 'read-only database',
      error: Object.assign(new Error('attempt to write a readonly database'), { code: 'P2010' }),
      phase: 'migration' as const,
      expected: { code: 'database_migration_failed', retryable: true }
    },
    {
      name: 'locked database',
      error: Object.assign(new Error('write failed'), { code: 'SQLITE_BUSY' }),
      phase: 'migration' as const,
      expected: { code: 'database_migration_failed', retryable: true }
    },
    {
      name: 'full disk',
      error: Object.assign(new Error('database or disk is full'), { code: 'P2010' }),
      phase: 'migration' as const,
      expected: { code: 'database_migration_failed', retryable: true }
    }
  ])('classifies a $name without exposing engine text', ({ error, phase, expected }) => {
    const classified = classifyDatabaseFailure(error, phase)

    expect(classified).toMatchObject(expected)
    expect(classified.message).not.toContain(error.message)
  })

  it('uses a platform-neutral checksum for the frozen baseline payload', () => {
    expect(BASELINE_CHECKSUM).toBe(
      'e29d0483786c3ed2e1c9cd358369b254a54ccf54213931c5ef71a8fd4e161525'
    )
    expect(PROJECT_AGENT_CONTEXT_CHECKSUM).toBe(
      'f3b29cf4543d1739a0cd211ddea172dcfd18aa9d7c8f94d520913ab88cb977c6'
    )
    const verifier = [{ kind: 'table-exists', version: 1, table: 'probe' }] as const
    expect(checksumMigrationPayload('0001_test', ['one\r\ntwo'], verifier)).toBe(
      checksumMigrationPayload('0001_test', ['one\ntwo'], verifier)
    )
    expect(
      checksumMigrationPayload(
        '0001_test',
        [],
        [{ kind: 'table-exists', version: 1, table: 'probe\r\nname' }]
      )
    ).toBe(
      checksumMigrationPayload(
        '0001_test',
        [],
        [{ kind: 'table-exists', version: 1, table: 'probe\nname' }]
      )
    )
    const operation = (canonicalTableDdl: string) =>
      [
        {
          kind: 'rebuild-table-set',
          version: 1,
          tables: [{ tableName: 'Probe', canonicalTableDdl, columns: ['id'] }],
          dropOrder: ['Probe'],
          indexes: []
        }
      ] as const
    expect(checksumMigrationPayload('0001_test', [], verifier, operation('one\r\ntwo'))).toBe(
      checksumMigrationPayload('0001_test', [], verifier, operation('one\ntwo'))
    )
  })

  it('backfills searchable literature text without changing historical metadata', async () => {
    storageRoot = await mkdtemp(join(tmpdir(), 'literature-search-upgrade-'))
    client = createProjectDbClient(storageRoot)
    await client.$executeRawUnsafe('PRAGMA legacy_alter_table = ON')
    await createDatabaseAtReleasedManifest(
      client,
      MIGRATION_MANIFEST.filter(({ id }) => id < '0038_literature_search_text')
    )
    await client.$executeRaw`INSERT INTO "LiteratureItem" (id, "itemType", title, abstract, "containerTitle", "metadataRevision", "updatedAt")
      VALUES ('historical', 'book', 'ÉTUDE', '95% confidence gene_A', 'Биология', 7, 123456789)`
    await client.$executeRaw`INSERT INTO "LiteratureCreator" (id, "nameMode", "givenName", "familyName", "normalizedName", "updatedAt")
      VALUES ('historical-author', 'person', 'Jane', 'Smith', 'smith jane', 123456789)`
    await client.$executeRaw`INSERT INTO "LiteratureItemCreator" ("itemId", "creatorId", "creatorType", ordinal)
      VALUES ('historical', 'historical-author', 'author', 0)`
    const batch = Array.from({ length: 501 }, (_, index) => ({
      id: `batch-${index}`,
      title: 'Überblick batch'
    }))
    await client.$executeRaw`INSERT INTO "LiteratureItem" (id, "itemType", title, "updatedAt")
      SELECT json_extract(value, '$.id'), 'book', json_extract(value, '$.title'), 123456789 FROM json_each(${JSON.stringify(batch)})`
    await client.$executeRaw`INSERT INTO "LiteratureCreator" (id, "nameMode", "literalName", "normalizedName", "updatedAt")
      SELECT json_extract(value, '$.id'), 'organization', 'ÉTUDE Institute', 'étude institute', 123456789 FROM json_each(${JSON.stringify(batch)})`
    await migrateApplicationDatabase(client)
    const catalog = new LiteratureCatalog(async () => client!)
    for (const query of ['étude', '95%', 'gene_A', 'Jane Smith', 'Smith Jane', 'биология'])
      expect((await catalog.search({ scope: 'library', query })).totalCount).toBe(1)
    expect(
      await client.$queryRaw`SELECT title, "normalizedTitle", "normalizedAbstract", "normalizedContainerTitle", "metadataRevision", "updatedAt" FROM "LiteratureItem" WHERE id = 'historical'`
    ).toEqual([
      {
        title: 'ÉTUDE',
        normalizedTitle: 'étude',
        normalizedAbstract: '95% confidence gene_a',
        normalizedContainerTitle: 'биология',
        metadataRevision: 7,
        updatedAt: new Date(123456789)
      }
    ])
    expect(
      (await catalog.search({ scope: 'library', query: 'überblick batch', allItemIds: true }))
        .totalCount
    ).toBe(501)
    expect(
      await client.literatureCreator.count({ where: { normalizedDisplayName: 'étude institute' } })
    ).toBe(501)
    const before = await client.literatureItem.findUniqueOrThrow({ where: { id: 'historical' } })
    await migrateApplicationDatabase(client)
    expect(await client.literatureItem.findUniqueOrThrow({ where: { id: 'historical' } })).toEqual(
      before
    )
  })

  it(
    'fills derived literature text when adopting an already current schema',
    async () => {
      storageRoot = await mkdtemp(join(tmpdir(), 'literature-search-adoption-'))
      client = createProjectDbClient(storageRoot)
      await createDatabaseAtReleasedManifest(client)
      await client.$executeRaw`INSERT INTO "LiteratureItem" (id, "itemType", title, "updatedAt")
        VALUES ('adopted', 'book', 'ÉTUDE', CURRENT_TIMESTAMP)`
      await client.$executeRaw`DELETE FROM "_open_science_migrations" WHERE id >= '0038_literature_search_text'`
      await migrateApplicationDatabase(client)
      expect(
        (
          await new LiteratureCatalog(async () => client!).search({
            scope: 'library',
            query: 'étude'
          })
        ).totalCount
      ).toBe(1)
    },
    WINDOWS_SQLITE_TEST_TIMEOUT_MS
  )

  it('rolls back a failed literature text backfill and retries the upgrade', async () => {
    storageRoot = await mkdtemp(join(tmpdir(), 'literature-search-rollback-'))
    client = createProjectDbClient(storageRoot)
    await client.$executeRawUnsafe('PRAGMA legacy_alter_table = ON')
    await createDatabaseAtReleasedManifest(
      client,
      MIGRATION_MANIFEST.filter(({ id }) => id < '0038_literature_search_text')
    )
    await client.$executeRaw`INSERT INTO "LiteratureItem" (id, "itemType", title, "updatedAt") VALUES ('old', 'book', 'Überblick', 123456789)`
    await client.$executeRawUnsafe(
      `CREATE TEMP TRIGGER refuse_search_backfill BEFORE UPDATE ON "LiteratureItem" BEGIN SELECT RAISE(ABORT, 'backfill blocked'); END`
    )
    await expect(migrateApplicationDatabase(client)).rejects.toBeDefined()
    expect(
      await client.$queryRaw`SELECT id FROM "_open_science_migrations" WHERE id = '0038_literature_search_text'`
    ).toEqual([])
    const columns = await client.$queryRaw<{ name: string }[]>`PRAGMA table_info("LiteratureItem")`
    expect(columns.some(({ name }) => name === 'normalizedTitle')).toBe(false)
    await client.$executeRawUnsafe('DROP TRIGGER refuse_search_backfill')
    await migrateApplicationDatabase(client)
    expect(
      (
        await new LiteratureCatalog(async () => client!).search({
          scope: 'library',
          query: 'überblick'
        })
      ).totalCount
    ).toBe(1)
  })

  it('creates the final literature uniqueness policy and verifies it on restart', async () => {
    storageRoot = await mkdtemp(join(tmpdir(), 'open-science-explicit-duplicates-'))
    client = createProjectDbClient(storageRoot)
    await migrateApplicationDatabase(client)
    const original = await client.literatureItem.create({
      data: {
        itemType: 'journalArticle',
        title: 'Existing study',
        identifiers: {
          create: { scheme: 'doi', rawValue: '10.1234/study', normalizedValue: '10.1234/study' }
        }
      }
    })
    await expect(
      client.literatureItem.findUnique({ where: { id: original.id } })
    ).resolves.toMatchObject({ title: 'Existing study' })
    await client.literatureItem.create({
      data: {
        itemType: 'journalArticle',
        title: 'Independent study',
        identifiers: {
          create: { scheme: 'doi', rawValue: '10.1234/study', normalizedValue: '10.1234/study' }
        }
      }
    })
    await expect(
      client.literatureIdentifier.create({
        data: {
          itemId: original.id,
          scheme: 'doi',
          rawValue: '10.1234/study',
          normalizedValue: '10.1234/study'
        }
      })
    ).rejects.toMatchObject({ code: 'P2002' })
    await expect(migrateApplicationDatabase(client)).resolves.toMatchObject({ applied: [] })
    await client.literatureItem.deleteMany({ where: { id: { not: original.id } } })
    await client.$executeRawUnsafe(
      'CREATE UNIQUE INDEX "LiteratureIdentifier_identity_key" ON "LiteratureIdentifier"("scheme", "normalizedValue")'
    )
    await expect(migrateApplicationDatabase(client)).rejects.toMatchObject({
      code: 'database_validation_failed'
    })
  })

  it(
    'commits a slow ordinary migration and its ledger entry atomically',
    async () => {
      storageRoot = await mkdtemp(join(tmpdir(), 'slow-migration-'))
      client = createProjectDbClient(storageRoot)
      const execute = migrationSqlExecutor.execute
      let delayed = false
      vi.spyOn(migrationSqlExecutor, 'execute').mockImplementation(
        async (target, statement, ...values) => {
          if (!delayed && statement === grantedLocalRootsMigration.statements[0]) {
            delayed = true
            // Reproduce scanner/disk latency exceeding Prisma's default 5-second transaction.
            await delay(6_000)
          }
          return execute(target, statement, ...values)
        }
      )

      await expect(migrateApplicationDatabase(client)).resolves.toMatchObject({
        applied: expect.arrayContaining([grantedLocalRootsMigration.id])
      })
      expect(delayed).toBe(true)
      await expect(
        client.$queryRawUnsafe('SELECT COUNT(*) AS count FROM "GrantedLocalRoot"')
      ).resolves.toEqual([{ count: 0n }])
      await expect(migrateApplicationDatabase(client)).resolves.toMatchObject({ applied: [] })
    },
    WINDOWS_SQLITE_TEST_TIMEOUT_MS
  )

  it('records the runtime baseline once for a fresh database', async () => {
    storageRoot = await mkdtemp(join(tmpdir(), 'open-science 数据 baseline-'))
    client = createProjectDbClient(storageRoot)
    const compatibility: Array<{ sqliteVersion: string }> = []

    await expect(
      migrateApplicationDatabase(client, {
        onCompatibilityVerified: (value) => compatibility.push(value)
      })
    ).resolves.toEqual({
      adoptedLegacy: false,
      applied: [
        '0001_runtime_schema_baseline',
        '0002_project_agent_context',
        '0003_granted_local_roots',
        '0004_review_assessment_snapshots',
        '0005_project_preview_state_owner_fk',
        '0006_database_domain_constraints',
        '0007_notification_attention_metadata',
        '0008_database_json_constraints',
        '0009_vision_evidence',
        '0010_compute_password_auth',
        '0011_cross_resource_tags',
        '0012_tag_ordering',
        '0013_session_projection',
        '0014_review_query_indexes',
        '0015_session_model_call_usage',
        '0016_compute_job_sensitive_data_encryption',
        '0017_agent_memory_project_scope',
        '0018_session_auxiliary_turn_usage',
        '0019_session_usage_attribution',
        '0020_compute_job_analysis_state',
        '0021_compute_job_analysis_constraints',
        '0022_memory_global_content_unique',
        '0023_compute_job_operation',
        '0024_compute_job_file_evidence',
        '0025_managed_file_version_foundation',
        '0026_compute_job_remote_cleanup',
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
      from: null,
      to: '0062_literature_collection_search'
    })
    expect(compatibility).toEqual([{ sqliteVersion: expect.stringMatching(/^\d+\.\d+\.\d+$/) }])
    await expect(
      client.project.create({ data: { id: 'project-1', name: 'Project' } })
    ).resolves.toMatchObject({ id: 'project-1' })

    await client.$disconnect()
    client = createProjectDbClient(storageRoot)

    await expect(migrateApplicationDatabase(client)).resolves.toEqual({
      adoptedLegacy: false,
      applied: [],
      from: '0062_literature_collection_search',
      to: '0062_literature_collection_search'
    })
  })

  it('materializes the generated current target after applying the full manifest', async () => {
    storageRoot = await mkdtemp(join(tmpdir(), 'open-science-database-current-target-'))
    client = createProjectDbClient(storageRoot)

    await migrateApplicationDatabase(client)

    await expect(verifyCurrentApplicationSchema(client)).resolves.toBeUndefined()
  })

  it('upgrades a database at the released main tail without rewriting its ledger', async () => {
    storageRoot = await mkdtemp(join(tmpdir(), 'open-science-database-main-tail-upgrade-'))
    client = createProjectDbClient(storageRoot)
    await createDatabaseAtReleasedManifest(client)
    await client.$executeRawUnsafe('DROP TABLE "BackgroundResultDelivery"')
    await client.$executeRawUnsafe('DROP TABLE IF EXISTS "LiteratureMetadataCommitReceipt"')
    await client.$executeRawUnsafe(
      `DELETE FROM "_open_science_migrations" WHERE "id" >= '0034_background_result_delivery'`
    )

    await expect(migrateApplicationDatabase(client)).resolves.toEqual({
      adoptedLegacy: false,
      applied: [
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
      from: '0033_compute_job_harvest_retry',
      to: '0062_literature_collection_search'
    })
    await expect(
      client.$queryRaw<Array<{ name: string }>>`
        SELECT "name" FROM "sqlite_schema"
        WHERE "type" = 'table' AND "name" = 'BackgroundResultDelivery'
      `
    ).resolves.toEqual([{ name: 'BackgroundResultDelivery' }])
    await expect(verifyCurrentApplicationSchema(client)).resolves.toBeUndefined()
  })

  it('rejects the obsolete pre-release agent memory ledger without rewriting it', async () => {
    storageRoot = await mkdtemp(join(tmpdir(), 'open-science-database-pre-release-memory-'))
    client = createProjectDbClient(storageRoot)
    await migrateApplicationDatabase(client)
    await client.memoryEntry.create({
      data: {
        id: 'memory-1',
        categoryId: 'memory-category-about-you',
        content: 'Prefers concise answers',
        contentKey: 'prefers concise answers',
        origin: 'user'
      }
    })
    await client.$executeRawUnsafe(
      `UPDATE "_open_science_migrations" SET "id" = ?, "checksum" = ? WHERE "id" = ?`,
      '0016_agent_memory',
      '43bd42fc137a0a88fb513f701db6e3e19ed3bdb5b8ead5691b5fad3fb68fb01a',
      '0017_agent_memory_project_scope'
    )

    await expect(migrateApplicationDatabase(client)).rejects.toMatchObject({
      code: 'database_history_invalid',
      migrationId: '0016_agent_memory'
    })
    await expect(
      client.memoryEntry.findMany({ orderBy: { id: 'asc' }, select: { id: true, content: true } })
    ).resolves.toEqual([{ id: 'memory-1', content: 'Prefers concise answers' }])
    await expect(
      client.$queryRaw<Array<{ checksum: string; id: string }>>`
        SELECT "id", "checksum" FROM "_open_science_migrations"
        WHERE "id" IN ('0016_agent_memory', '0017_agent_memory_project_scope')
      `
    ).resolves.toEqual([
      {
        id: '0016_agent_memory',
        checksum: '43bd42fc137a0a88fb513f701db6e3e19ed3bdb5b8ead5691b5fad3fb68fb01a'
      }
    ])
  })

  it(
    'keeps historical aggregate-only turn usage when adding exact model-call storage',
    async () => {
      storageRoot = await mkdtemp(join(tmpdir(), 'open-science-database-model-call-usage-'))
      client = createProjectDbClient(storageRoot)
      await createDatabaseAtReleasedManifest(client)
      await removeLiteratureFoundationSchema(client)
      await client.$executeRawUnsafe('DROP TABLE "SessionModelCallUsage"')
      await client.$executeRawUnsafe(
        'ALTER TABLE "SessionTurnUsage" DROP COLUMN "cachedReadTokens"'
      )
      await client.$executeRawUnsafe(
        'ALTER TABLE "SessionTurnUsage" DROP COLUMN "cachedWriteTokens"'
      )
      await client.$executeRawUnsafe('ALTER TABLE "SessionTurnUsage" DROP COLUMN "modelCallCount"')
      await client.$executeRawUnsafe('ALTER TABLE "SessionTurnUsage" DROP COLUMN "frameworkId"')
      await client.$executeRawUnsafe('ALTER TABLE "SessionTurnUsage" DROP COLUMN "providerId"')
      await client.$executeRawUnsafe('ALTER TABLE "SessionTurnUsage" DROP COLUMN "model"')
      await client.$executeRawUnsafe(
        'ALTER TABLE "SessionAuxiliaryTurnUsage" DROP COLUMN "providerId"'
      )
      await client.$executeRawUnsafe(
        `DELETE FROM "_open_science_migrations" WHERE "id" IN ('0015_session_model_call_usage', '0016_compute_job_sensitive_data_encryption', '0017_agent_memory_project_scope', '0018_session_auxiliary_turn_usage', '0019_session_usage_attribution', '0020_compute_job_analysis_state', '0021_compute_job_analysis_constraints', '0022_memory_global_content_unique', '0023_compute_job_operation', '0024_compute_job_file_evidence', '0025_managed_file_version_foundation', '0026_compute_job_remote_cleanup', '0027_project_session_defaults', '0028_database_numeric_and_null_constraints', '0029_compute_host_execution_mode', '0030_literature_foundation')`
      )
      await removeComputeAnalysisSchema(client, true)
      await client.$executeRawUnsafe('ALTER TABLE "ComputeJob" DROP COLUMN "fileEvidence"')
      await client.$executeRawUnsafe('ALTER TABLE "ComputeJob" DROP COLUMN "producerRunId"')
      await client.$executeRawUnsafe(
        'ALTER TABLE "ComputeJob" DROP COLUMN "sensitiveDataEncrypted"'
      )
      await client.$executeRaw`INSERT INTO "Project" ("id", "name", "updatedAt") VALUES ('project-1', 'Project', CURRENT_TIMESTAMP)`
      await client.$executeRawUnsafe(`INSERT INTO "Session" (
      "id", "number", "projectId", "title", "status", "presentedStatus", "createdAtMs", "updatedAtMs"
    ) VALUES ('session-1', 1, 'project-1', 'Session', 'idle', 'idle', 1, 2)`)
      await client.$executeRawUnsafe(`INSERT INTO "SessionTurnUsage" (
      "sessionId", "messageId", "completedAtMs", "inputTokens", "cacheTokens", "outputTokens", "isRootFrame"
    ) VALUES ('session-1', 'message-1', 2, 10, 4, 3, true)`)

      await expect(migrateApplicationDatabase(client)).resolves.toMatchObject({
        applied: [
          '0015_session_model_call_usage',
          '0016_compute_job_sensitive_data_encryption',
          '0017_agent_memory_project_scope',
          '0018_session_auxiliary_turn_usage',
          '0019_session_usage_attribution',
          '0020_compute_job_analysis_state',
          '0021_compute_job_analysis_constraints',
          '0022_memory_global_content_unique',
          '0023_compute_job_operation',
          '0024_compute_job_file_evidence',
          '0025_managed_file_version_foundation',
          '0026_compute_job_remote_cleanup',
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
        ]
      })
      await expect(
        client.sessionTurnUsage.findUnique({
          where: { sessionId_messageId: { sessionId: 'session-1', messageId: 'message-1' } }
        })
      ).resolves.toMatchObject({
        cachedReadTokens: null,
        cachedWriteTokens: null,
        modelCallCount: null
      })
      await expect(client.sessionModelCallUsage.count()).resolves.toBe(0)
    },
    WINDOWS_SQLITE_TEST_TIMEOUT_MS
  )

  it('upgrades a pre-ledger ComputeJob table while preserving historical rows', async () => {
    storageRoot = await mkdtemp(join(tmpdir(), 'open-science-jobs-3a-to-current-'))
    client = createProjectDbClient(storageRoot)
    await client.$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS "ComputeJob" (
      "id" TEXT NOT NULL PRIMARY KEY,
      "providerId" TEXT NOT NULL,
      "shape" TEXT NOT NULL,
      "sessionId" TEXT NOT NULL,
      "projectId" TEXT NOT NULL,
      "status" TEXT NOT NULL DEFAULT 'submitted',
      "intent" TEXT NOT NULL,
      "command" TEXT NOT NULL,
      "commandHash" TEXT NOT NULL,
      "environment" TEXT,
      "resourceRequest" TEXT,
      "inputManifest" TEXT,
      "outputManifest" TEXT,
      "harvestConfig" TEXT,
      "timeoutSeconds" INTEGER,
      "remoteWorkdir" TEXT,
      "remoteHandle" TEXT,
      "exitCode" INTEGER,
      "stdoutTail" TEXT,
      "stderrTail" TEXT,
      "errorCode" TEXT,
      "lastPollError" TEXT,
      "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      "submittedAt" DATETIME,
      "startedAt" DATETIME,
      "finishedAt" DATETIME,
      "harvestedAt" DATETIME
    )`)
    await client.$executeRawUnsafe(
      `INSERT INTO "ComputeJob" ("id","providerId","shape","sessionId","projectId","intent","command","commandHash","status","createdAt")
       VALUES ('old-job-1','ssh:test','direct_ssh','s1','p1','legacy intent','echo ok','hash123','submitted',CURRENT_TIMESTAMP)`
    )

    await expect(migrateApplicationDatabase(client)).resolves.toMatchObject({
      adoptedLegacy: true,
      applied: [
        '0001_runtime_schema_baseline',
        '0002_project_agent_context',
        '0003_granted_local_roots',
        '0004_review_assessment_snapshots',
        '0005_project_preview_state_owner_fk',
        '0006_database_domain_constraints',
        '0007_notification_attention_metadata',
        '0008_database_json_constraints',
        '0009_vision_evidence',
        '0010_compute_password_auth',
        '0011_cross_resource_tags',
        '0012_tag_ordering',
        '0013_session_projection',
        '0014_review_query_indexes',
        '0015_session_model_call_usage',
        '0016_compute_job_sensitive_data_encryption',
        '0017_agent_memory_project_scope',
        '0018_session_auxiliary_turn_usage',
        '0019_session_usage_attribution',
        '0020_compute_job_analysis_state',
        '0021_compute_job_analysis_constraints',
        '0022_memory_global_content_unique',
        '0023_compute_job_operation',
        '0024_compute_job_file_evidence',
        '0025_managed_file_version_foundation',
        '0026_compute_job_remote_cleanup',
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
      ]
    })
    await expect(migrateApplicationDatabase(client)).resolves.toMatchObject({ applied: [] })
    await expect(
      client.$queryRaw<
        Array<{
          id: string
          intent: string
          harvestError: string | null
          leftOnRemote: boolean | null
          notifiedAt: Date | null
          notificationConsumedAt: Date | null
        }>
      >`SELECT "id", "intent", "harvestError", "leftOnRemote", "notifiedAt", "notificationConsumedAt"
        FROM "ComputeJob" WHERE "id" = 'old-job-1'`
    ).resolves.toEqual([
      {
        id: 'old-job-1',
        intent: 'legacy intent',
        harvestError: null,
        leftOnRemote: null,
        notifiedAt: null,
        notificationConsumedAt: null
      }
    ])
  })

  it('preserves existing jobs while adding authentication failures idempotently', async () => {
    storageRoot = await mkdtemp(join(tmpdir(), 'open-science-compute-auth-job-errors-'))
    client = createProjectDbClient(storageRoot)
    await createDatabaseAtMigration0005(client)
    await client.$executeRawUnsafe(
      `INSERT INTO "Project" ("id", "name", "updatedAt") VALUES ('project-1', 'Project', CURRENT_TIMESTAMP)`
    )
    await client.$executeRawUnsafe(`INSERT INTO "ComputeJob" (
      "id", "providerId", "shape", "sessionId", "projectId", "status", "intent",
      "command", "commandHash", "errorCode"
    ) VALUES (
      'job-preserved', 'ssh:host', 'direct_ssh', 'session-1', 'project-1', 'failed',
      'intent', 'command', 'hash', 'job_failed'
    )`)

    await expect(migrateApplicationDatabase(client)).resolves.toMatchObject({
      applied: expect.arrayContaining(['0010_compute_password_auth']),
      to: '0062_literature_collection_search'
    })
    await expect(
      client.$executeRawUnsafe(
        `UPDATE "ComputeJob" SET "errorCode" = 'authentication_failed' WHERE "id" = 'job-preserved'`
      )
    ).resolves.toBe(1)
    await expect(
      client.$queryRaw<Array<{ id: string; errorCode: string }>>`
        SELECT "id", "errorCode" FROM "ComputeJob" WHERE "id" = 'job-preserved'
      `
    ).resolves.toEqual([{ id: 'job-preserved', errorCode: 'authentication_failed' }])
    await expect(migrateApplicationDatabase(client)).resolves.toMatchObject({ applied: [] })
  })

  it('replays 0006 when its constraint indexes are incomplete', async () => {
    storageRoot = await mkdtemp(join(tmpdir(), 'open-science-database-0006-index-replay-'))
    client = createProjectDbClient(storageRoot)
    const notificationIndex = MIGRATION_MANIFEST.findIndex(
      (migration) => migration.id === '0007_notification_attention_metadata'
    )
    expect(notificationIndex).toBeGreaterThan(0)
    await createDatabaseAtReleasedManifest(client, MIGRATION_MANIFEST.slice(0, notificationIndex))
    await client.$executeRawUnsafe('DROP INDEX "ComputeJob_status_idx"')
    await client.$executeRawUnsafe(`DELETE FROM "_open_science_migrations"
      WHERE "id" IN ('0006_database_domain_constraints', '0007_notification_attention_metadata', '0008_database_json_constraints', '0009_vision_evidence', '0010_compute_password_auth', '0011_cross_resource_tags', '0012_tag_ordering', '0013_session_projection', '0014_review_query_indexes', '0015_session_model_call_usage', '0016_compute_job_sensitive_data_encryption', '0017_agent_memory_project_scope', '0018_session_auxiliary_turn_usage', '0019_session_usage_attribution', '0020_compute_job_analysis_state', '0021_compute_job_analysis_constraints', '0022_memory_global_content_unique', '0023_compute_job_operation', '0024_compute_job_file_evidence', '0025_managed_file_version_foundation', '0026_compute_job_remote_cleanup', '0027_project_session_defaults', '0028_database_numeric_and_null_constraints', '0029_compute_host_execution_mode', '0030_literature_foundation')`)

    await expect(migrateApplicationDatabase(client)).resolves.toMatchObject({
      applied: [
        '0006_database_domain_constraints',
        '0007_notification_attention_metadata',
        '0008_database_json_constraints',
        '0009_vision_evidence',
        '0010_compute_password_auth',
        '0011_cross_resource_tags',
        '0012_tag_ordering',
        '0013_session_projection',
        '0014_review_query_indexes',
        '0015_session_model_call_usage',
        '0016_compute_job_sensitive_data_encryption',
        '0017_agent_memory_project_scope',
        '0018_session_auxiliary_turn_usage',
        '0019_session_usage_attribution',
        '0020_compute_job_analysis_state',
        '0021_compute_job_analysis_constraints',
        '0022_memory_global_content_unique',
        '0023_compute_job_operation',
        '0024_compute_job_file_evidence',
        '0025_managed_file_version_foundation',
        '0026_compute_job_remote_cleanup',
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
      from: '0005_project_preview_state_owner_fk',
      to: '0062_literature_collection_search'
    })
    await expect(verifyCurrentApplicationSchema(client)).resolves.toBeUndefined()
  })

  it('upgrades valid 0005 rows while preserving known retired columns', async () => {
    storageRoot = await mkdtemp(join(tmpdir(), 'open-science-database-0006-upgrade-'))
    client = createProjectDbClient(storageRoot)
    await createDatabaseAtMigration0005(client)
    await client.$executeRawUnsafe('ALTER TABLE "Review" ADD COLUMN "summary" TEXT')
    await client.$executeRawUnsafe('ALTER TABLE "Review" ADD COLUMN "checks" TEXT')
    await client.$executeRawUnsafe('ALTER TABLE "Review" ADD COLUMN "reasoning" TEXT')
    await client.$executeRawUnsafe('ALTER TABLE "Finding" ADD COLUMN "severity" TEXT')
    await client.$executeRawUnsafe(`INSERT INTO "Review" (
      "id", "projectId", "sessionId", "turnMessageId", "lifecycle", "outcome",
      "updatedAt", "summary", "checks", "reasoning"
    ) VALUES (
      'review-1', 'project-1', 'session-1', 'message-1', 'complete', 'pass',
      CURRENT_TIMESTAMP, 'summary', 'checks', 'reasoning'
    )`)
    await client.$executeRawUnsafe(`INSERT INTO "Finding" (
      "id", "reviewId", "status", "resolution", "sortIndex", "reflagCount", "severity"
    ) VALUES ('finding-1', 'review-1', 'warn', 'resolved', 2, 1, 'legacy')`)
    await client.$executeRawUnsafe(`INSERT INTO "ReviewFindingDisposition" (
      "id", "sourceFindingId", "causeReviewId", "sequence", "trigger", "outcome"
    ) VALUES (
      'disposition-1', 'finding-1', 'review-1', 1, 'review_submission', 'resolved'
    )`)
    await client.$executeRawUnsafe(`INSERT INTO "ReviewScopeSnapshot" (
      "id", "projectId", "sessionId", "reviewId", "scopeTurnMessageId", "state",
      "snapshotJson", "checksum", "storageKey", "blockCount"
    ) VALUES (
      'snapshot-1', 'project-1', 'session-1', 'review-1', 'message-1', 'ready',
      '{}', 'checksum', 'snapshot-key', 0
    )`)
    await client.$executeRawUnsafe(`INSERT INTO "ComputeJob" (
      "id", "providerId", "shape", "sessionId", "projectId", "status", "intent",
      "command", "commandHash", "errorCode", "timeoutSeconds", "notifiedAt",
      "notificationConsumedAt"
    ) VALUES (
      'job-1', 'ssh:host', 'direct_ssh', 'session-1', 'project-1', 'failed', 'intent',
      'command', 'hash', 'job_failed', 60, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
    )`)
    await client.$executeRawUnsafe(`INSERT INTO "ComputeHost" (
      "id", "providerId", "displayName", "shape", "sshAlias", "scratchRoot",
      "scratchPinned", "concurrencyLimit", "detailsUpdatedAt", "detailsUpdatedBy", "updatedAt"
    ) VALUES (
      'host-1', 'ssh:host', 'Host', 'direct_ssh', 'host', '/scratch', true, 2,
      CURRENT_TIMESTAMP, 'user', CURRENT_TIMESTAMP
    )`)
    await client.$executeRawUnsafe(`INSERT INTO "GrantedLocalRoot" (
      "id", "path", "name", "access", "updatedAt"
    ) VALUES ('root-1', '/data', 'Data', 'rw', CURRENT_TIMESTAMP)`)

    await expect(migrateApplicationDatabase(client)).resolves.toEqual({
      adoptedLegacy: false,
      applied: [
        '0006_database_domain_constraints',
        '0007_notification_attention_metadata',
        '0008_database_json_constraints',
        '0009_vision_evidence',
        '0010_compute_password_auth',
        '0011_cross_resource_tags',
        '0012_tag_ordering',
        '0013_session_projection',
        '0014_review_query_indexes',
        '0015_session_model_call_usage',
        '0016_compute_job_sensitive_data_encryption',
        '0017_agent_memory_project_scope',
        '0018_session_auxiliary_turn_usage',
        '0019_session_usage_attribution',
        '0020_compute_job_analysis_state',
        '0021_compute_job_analysis_constraints',
        '0022_memory_global_content_unique',
        '0023_compute_job_operation',
        '0024_compute_job_file_evidence',
        '0025_managed_file_version_foundation',
        '0026_compute_job_remote_cleanup',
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
      from: '0005_project_preview_state_owner_fk',
      to: '0062_literature_collection_search'
    })
    await expect(
      client.$queryRaw<
        Array<{
          summary: string
          checks: string
          reasoning: string
          severity: string
          dispositionCount: bigint
          snapshotCount: bigint
          jobCount: bigint
          hostCount: bigint
          rootCount: bigint
        }>
      >`SELECT
        "Review"."summary", "Review"."checks", "Review"."reasoning", "Finding"."severity",
        (SELECT COUNT(*) FROM "ReviewFindingDisposition") AS "dispositionCount",
        (SELECT COUNT(*) FROM "ReviewScopeSnapshot") AS "snapshotCount",
        (SELECT COUNT(*) FROM "ComputeJob") AS "jobCount",
        (SELECT COUNT(*) FROM "ComputeHost") AS "hostCount",
        (SELECT COUNT(*) FROM "GrantedLocalRoot") AS "rootCount"
      FROM "Review" JOIN "Finding" ON "Finding"."reviewId" = "Review"."id"`
    ).resolves.toEqual([
      {
        summary: 'summary',
        checks: 'checks',
        reasoning: 'reasoning',
        severity: 'legacy',
        dispositionCount: 1n,
        snapshotCount: 1n,
        jobCount: 1n,
        hostCount: 1n,
        rootCount: 1n
      }
    ])
    await expect(
      client.$queryRaw<
        Array<{
          authenticationMode: string
          authenticationRevision: number
          sshAlias: string
          credentialCount: bigint
        }>
      >`SELECT
        "authenticationMode", "authenticationRevision", "sshAlias",
        (SELECT COUNT(*) FROM "ComputeCredential") AS "credentialCount"
      FROM "ComputeHost" WHERE "id" = 'host-1'`
    ).resolves.toEqual([
      {
        authenticationMode: 'ssh_config',
        authenticationRevision: 1,
        sshAlias: 'host',
        credentialCount: 0n
      }
    ])
    await expect(verifyCurrentApplicationSchema(client)).resolves.toBeUndefined()
  })

  it(
    'rolls back 0006 when historical rows violate the new contract',
    async () => {
      storageRoot = await mkdtemp(join(tmpdir(), 'open-science-database-0006-invalid-'))
      client = createProjectDbClient(storageRoot)
      await createDatabaseAtMigration0005(client)
      await client.$executeRawUnsafe(`INSERT INTO "Review" (
      "id", "projectId", "sessionId", "turnMessageId", "lifecycle", "updatedAt"
    ) VALUES ('invalid-review', 'project-1', 'session-1', 'message-1', 'unknown', CURRENT_TIMESTAMP)`)

      await expect(migrateApplicationDatabase(client)).rejects.toMatchObject({
        code: 'database_validation_failed',
        migrationId: '0006_database_domain_constraints'
      })
      await expect(
        client.$queryRaw<Array<{ id: string }>>`
        SELECT "id" FROM "_open_science_migrations" ORDER BY "id" DESC LIMIT 1
      `
      ).resolves.toEqual([{ id: '0005_project_preview_state_owner_fk' }])
      await expect(
        client.$queryRaw<Array<{ lifecycle: string }>>`
        SELECT "lifecycle" FROM "Review" WHERE "id" = 'invalid-review'
      `
      ).resolves.toEqual([{ lifecycle: 'unknown' }])
      await expect(
        client.$queryRaw<Array<{ sql: string }>>`
        SELECT "sql" FROM "sqlite_schema" WHERE "type" = 'table' AND "name" = 'Review'
      `
      ).resolves.toEqual([{ sql: expect.not.stringContaining('Review_lifecycle_check') }])
    },
    WINDOWS_SQLITE_TEST_TIMEOUT_MS
  )

  it('rejects schema objects outside the generated current target', async () => {
    storageRoot = await mkdtemp(join(tmpdir(), 'open-science-database-current-drift-'))
    client = createProjectDbClient(storageRoot)
    await migrateApplicationDatabase(client)
    await client.$executeRawUnsafe('CREATE TABLE "UnversionedDrift" ("id" TEXT PRIMARY KEY)')

    await expect(verifyCurrentApplicationSchema(client)).rejects.toThrow(/unexpected tables/)
  })

  it('keeps a recovery snapshot when final verification rejects current schema drift', async () => {
    storageRoot = await mkdtemp(join(tmpdir(), 'open-science-database-final-verification-'))
    const databasePath = join(storageRoot, 'open-science.db')
    const backupPath = `${databasePath}.before-0001_runtime_schema_baseline.backup`
    client = createProjectDbClient(storageRoot)
    await migrateApplicationDatabase(client, { databasePath })
    await client.$executeRawUnsafe('VACUUM INTO ?', backupPath)
    await client.$executeRawUnsafe('CREATE TABLE "UnversionedDrift" ("id" TEXT PRIMARY KEY)')
    const retiredManifest = MIGRATION_MANIFEST.map((migration) => ({
      ...migration,
      backupOnApply: 'none' as const,
      backupRetention: 'delete-after-success' as const
    }))
    const retired: unknown[] = []

    await expect(
      migrateApplicationDatabaseWithManifest(client, retiredManifest, {
        databasePath,
        onBackupRetired: (event) => retired.push(event)
      })
    ).rejects.toMatchObject({
      code: 'database_validation_failed',
      migrationId: '0062_literature_collection_search'
    })
    expect(retired).toEqual([])
    await expect(access(backupPath)).resolves.toBeUndefined()
  })

  it('applies a pending manifest suffix after the recorded baseline', async () => {
    storageRoot = await mkdtemp(join(tmpdir(), 'open-science-database-suffix-'))
    client = createProjectDbClient(storageRoot)
    await migrateApplicationDatabase(client)
    const future = futureTestMigration()

    await expect(
      migrateApplicationDatabaseWithManifest(client, [...MIGRATION_MANIFEST, future])
    ).resolves.toEqual({
      adoptedLegacy: false,
      applied: ['9997_test_suffix'],
      from: '0062_literature_collection_search',
      to: '9997_test_suffix'
    })
    await expect(
      client.$queryRaw<Array<{ id: string }>>`
        SELECT "id" FROM "_open_science_migrations" ORDER BY "id"
      `
    ).resolves.toEqual([
      { id: '0001_runtime_schema_baseline' },
      { id: '0002_project_agent_context' },
      { id: '0003_granted_local_roots' },
      { id: '0004_review_assessment_snapshots' },
      { id: '0005_project_preview_state_owner_fk' },
      { id: '0006_database_domain_constraints' },
      { id: '0007_notification_attention_metadata' },
      { id: '0008_database_json_constraints' },
      { id: '0009_vision_evidence' },
      { id: '0010_compute_password_auth' },
      { id: '0011_cross_resource_tags' },
      { id: '0012_tag_ordering' },
      { id: '0013_session_projection' },
      { id: '0014_review_query_indexes' },
      { id: '0015_session_model_call_usage' },
      { id: '0016_compute_job_sensitive_data_encryption' },
      { id: '0017_agent_memory_project_scope' },
      { id: '0018_session_auxiliary_turn_usage' },
      { id: '0019_session_usage_attribution' },
      { id: '0020_compute_job_analysis_state' },
      { id: '0021_compute_job_analysis_constraints' },
      { id: '0022_memory_global_content_unique' },
      { id: '0023_compute_job_operation' },
      { id: '0024_compute_job_file_evidence' },
      { id: '0025_managed_file_version_foundation' },
      { id: '0026_compute_job_remote_cleanup' },
      { id: '0027_project_session_defaults' },
      { id: '0028_database_numeric_and_null_constraints' },
      { id: '0029_compute_host_execution_mode' },
      { id: '0030_literature_foundation' },
      { id: '0031_project_archive_revision' },
      { id: '0032_permission_approval_summary' },
      { id: '0033_compute_job_harvest_retry' },
      { id: '0034_background_result_delivery' },
      { id: '0035_literature_pdf_provenance' },
      { id: '0036_content_verification_observation' },
      { id: '0037_literature_inbox_integrity' },
      { id: '0038_literature_search_text' },
      { id: '0039_literature_metadata_commit_receipt' },
      { id: '0040_literature_collection_revision' },
      { id: '0041_bookmarks' },
      { id: '0042_classification_usage' },
      { id: '0043_pdf_annotations' },
      { id: '0044_literature_smart_collections' },
      { id: '0045_literature_smart_pause_run' },
      { id: '0046_journal_attributes' },
      { id: '0047_session_replay' },
      { id: '0048_pdf_annotation_sharing' },
      { id: '0049_pascalcase_table_names' },
      { id: '0050_literature_translation' },
      { id: '0051_literature_reading_status' },
      { id: '0052_literature_personal_note_search' },
      { id: '0053_literature_doi_identity' },
      { id: '0054_slurm_job_reliability' },
      { id: '0055_session_discussion_parent' },
      { id: '0056_compute_kubernetes_workspace' },
      { id: '0057_project_optimization_prompt' },
      { id: '0058_session_schedules' },
      { id: '0059_session_history' },
      { id: '0060_image_models' },
      { id: '0061_team_literature_links' },
      { id: '0062_literature_collection_search' },
      { id: '9997_test_suffix' }
    ])
  })

  it('does not back up a migration that does not request a backup', async () => {
    storageRoot = await mkdtemp(join(tmpdir(), 'open-science-database-no-backup-suffix-'))
    const databasePath = join(storageRoot, 'open-science.db')
    const backupEvents: unknown[] = []
    client = createProjectDbClient(storageRoot)
    await migrateApplicationDatabase(client, { databasePath })

    await migrateApplicationDatabaseWithManifest(
      client,
      [...MIGRATION_MANIFEST, futureTestMigration()],
      {
        databasePath,
        onBackupReady: (event) => backupEvents.push(event)
      }
    )

    expect(backupEvents).toEqual([])
  })

  it('creates one recovery snapshot for a ledger migration batch', async () => {
    storageRoot = await mkdtemp(join(tmpdir(), 'open-science-database-agent-context-backup-'))
    const databasePath = join(storageRoot, 'open-science.db')
    const backupPath = `${databasePath}.before-0002_project_agent_context.backup`
    const backupEvents: unknown[] = []
    client = createProjectDbClient(storageRoot)
    for (const statement of MIGRATION_MANIFEST[0]!.statements) {
      await client.$executeRawUnsafe(statement)
    }
    await client.$executeRawUnsafe(`CREATE TABLE "_open_science_migrations" (
      "id" TEXT NOT NULL PRIMARY KEY,
      "checksum" TEXT NOT NULL,
      "appliedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
    )`)
    await client.$executeRaw`
      INSERT INTO "_open_science_migrations" ("id", "checksum")
      VALUES (${'0001_runtime_schema_baseline'}, ${MIGRATION_MANIFEST[0]!.checksum})
    `
    await client.$executeRaw`
      INSERT INTO "Project" ("id", "name", "updatedAt")
      VALUES (${'project-1'}, ${'Preserved'}, ${new Date('2026-01-02T03:04:05Z')})
    `

    await expect(
      migrateApplicationDatabase(client, {
        databasePath,
        onBackupReady: (event) => backupEvents.push(event)
      })
    ).resolves.toEqual({
      adoptedLegacy: false,
      applied: [
        '0002_project_agent_context',
        '0003_granted_local_roots',
        '0004_review_assessment_snapshots',
        '0005_project_preview_state_owner_fk',
        '0006_database_domain_constraints',
        '0007_notification_attention_metadata',
        '0008_database_json_constraints',
        '0009_vision_evidence',
        '0010_compute_password_auth',
        '0011_cross_resource_tags',
        '0012_tag_ordering',
        '0013_session_projection',
        '0014_review_query_indexes',
        '0015_session_model_call_usage',
        '0016_compute_job_sensitive_data_encryption',
        '0017_agent_memory_project_scope',
        '0018_session_auxiliary_turn_usage',
        '0019_session_usage_attribution',
        '0020_compute_job_analysis_state',
        '0021_compute_job_analysis_constraints',
        '0022_memory_global_content_unique',
        '0023_compute_job_operation',
        '0024_compute_job_file_evidence',
        '0025_managed_file_version_foundation',
        '0026_compute_job_remote_cleanup',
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
      from: '0001_runtime_schema_baseline',
      to: '0062_literature_collection_search'
    })
    expect(backupEvents).toEqual([
      {
        migrationId: '0002_project_agent_context',
        path: backupPath,
        reused: false
      }
    ])
    await expect(access(backupPath)).resolves.toBeUndefined()
    await expect(
      readdir(storageRoot).then((entries) => entries.filter((entry) => entry.endsWith('.backup')))
    ).resolves.toEqual(['open-science.db.before-0002_project_agent_context.backup'])
    await expect(
      client.$queryRaw<Array<{ agentContext: string; name: string }>>`
        SELECT "agentContext", "name" FROM "Project" WHERE "id" = 'project-1'
      `
    ).resolves.toEqual([{ agentContext: '', name: 'Preserved' }])
  })

  it('rolls back a future migration and its ledger row when verification fails', async () => {
    storageRoot = await mkdtemp(join(tmpdir(), 'open-science-database-suffix-rollback-'))
    client = createProjectDbClient(storageRoot)
    await migrateApplicationDatabase(client)
    const futureBase = futureTestMigration()
    const statements = [
      `CREATE TABLE "MigrationSuffixProbe" ("id" TEXT NOT NULL PRIMARY KEY)`
    ] as const
    const verifiers = [
      { kind: 'table-exists', version: 1, table: 'MissingMigrationSuffixProbe' }
    ] as const
    const future = {
      ...futureBase,
      statements,
      verifiers,
      checksum: checksumMigrationPayload(futureBase.id, statements, verifiers)
    }

    await expect(
      migrateApplicationDatabaseWithManifest(client, [...MIGRATION_MANIFEST, future])
    ).rejects.toMatchObject({
      code: 'database_validation_failed',
      migrationId: '9997_test_suffix'
    })
    await expect(
      client.$queryRaw<Array<{ name: string }>>`
        SELECT "name" FROM "sqlite_schema"
        WHERE "type" = 'table' AND "name" = 'MigrationSuffixProbe'
      `
    ).resolves.toEqual([])
    await expect(
      client.$queryRaw<Array<{ id: string }>>`
        SELECT "id" FROM "_open_science_migrations" ORDER BY "id"
      `
    ).resolves.toEqual([
      { id: '0001_runtime_schema_baseline' },
      { id: '0002_project_agent_context' },
      { id: '0003_granted_local_roots' },
      { id: '0004_review_assessment_snapshots' },
      { id: '0005_project_preview_state_owner_fk' },
      { id: '0006_database_domain_constraints' },
      { id: '0007_notification_attention_metadata' },
      { id: '0008_database_json_constraints' },
      { id: '0009_vision_evidence' },
      { id: '0010_compute_password_auth' },
      { id: '0011_cross_resource_tags' },
      { id: '0012_tag_ordering' },
      { id: '0013_session_projection' },
      { id: '0014_review_query_indexes' },
      { id: '0015_session_model_call_usage' },
      { id: '0016_compute_job_sensitive_data_encryption' },
      { id: '0017_agent_memory_project_scope' },
      { id: '0018_session_auxiliary_turn_usage' },
      { id: '0019_session_usage_attribution' },
      { id: '0020_compute_job_analysis_state' },
      { id: '0021_compute_job_analysis_constraints' },
      { id: '0022_memory_global_content_unique' },
      { id: '0023_compute_job_operation' },
      { id: '0024_compute_job_file_evidence' },
      { id: '0025_managed_file_version_foundation' },
      { id: '0026_compute_job_remote_cleanup' },
      { id: '0027_project_session_defaults' },
      { id: '0028_database_numeric_and_null_constraints' },
      { id: '0029_compute_host_execution_mode' },
      { id: '0030_literature_foundation' },
      { id: '0031_project_archive_revision' },
      { id: '0032_permission_approval_summary' },
      { id: '0033_compute_job_harvest_retry' },
      { id: '0034_background_result_delivery' },
      { id: '0035_literature_pdf_provenance' },
      { id: '0036_content_verification_observation' },
      { id: '0037_literature_inbox_integrity' },
      { id: '0038_literature_search_text' },
      { id: '0039_literature_metadata_commit_receipt' },
      { id: '0040_literature_collection_revision' },
      { id: '0041_bookmarks' },
      { id: '0042_classification_usage' },
      { id: '0043_pdf_annotations' },
      { id: '0044_literature_smart_collections' },
      { id: '0045_literature_smart_pause_run' },
      { id: '0046_journal_attributes' },
      { id: '0047_session_replay' },
      { id: '0048_pdf_annotation_sharing' },
      { id: '0049_pascalcase_table_names' },
      { id: '0050_literature_translation' },
      { id: '0051_literature_reading_status' },
      { id: '0052_literature_personal_note_search' },
      { id: '0053_literature_doi_identity' },
      { id: '0054_slurm_job_reliability' },
      { id: '0055_session_discussion_parent' },
      { id: '0056_compute_kubernetes_workspace' },
      { id: '0057_project_optimization_prompt' },
      { id: '0058_session_schedules' },
      { id: '0059_session_history' },
      { id: '0060_image_models' },
      { id: '0061_team_literature_links' },
      { id: '0062_literature_collection_search' }
    ])
  })

  it('prunes to two recovery snapshots before a later migration fails', async () => {
    storageRoot = await mkdtemp(join(tmpdir(), 'open-science-database-failed-bounded-backups-'))
    const databasePath = join(storageRoot, 'open-science.db')
    client = createProjectDbClient(storageRoot)
    await migrateApplicationDatabase(client, { databasePath })
    await client.$executeRawUnsafe(
      'VACUUM INTO ?',
      `${databasePath}.before-0010_compute_password_auth.backup`
    )
    await client.$executeRawUnsafe(
      'VACUUM INTO ?',
      `${databasePath}.before-0011_cross_resource_tags.backup`
    )
    const futureBase = futureTestMigration()
    const statements = [
      `CREATE TABLE "MigrationSuffixProbe" ("id" TEXT NOT NULL PRIMARY KEY)`
    ] as const
    const verifiers = [
      { kind: 'table-exists', version: 1, table: 'MissingMigrationSuffixProbe' }
    ] as const
    const future = {
      ...futureBase,
      statements,
      verifiers,
      checksum: checksumMigrationPayload(futureBase.id, statements, verifiers),
      backupOnApply: 'required' as const
    }

    await expect(
      migrateApplicationDatabaseWithManifest(client, [...MIGRATION_MANIFEST, future], {
        databasePath
      })
    ).rejects.toMatchObject({
      code: 'database_validation_failed',
      migrationId: future.id
    })
    await expect(
      readdir(storageRoot).then((entries) =>
        entries.filter((entry) => entry.endsWith('.backup')).sort()
      )
    ).resolves.toEqual([
      'open-science.db.before-0011_cross_resource_tags.backup',
      `open-science.db.before-${future.id}.backup`
    ])
  })

  it('rejects a migration when its required column is missing', async () => {
    storageRoot = await mkdtemp(join(tmpdir(), 'open-science-database-column-verifier-'))
    client = createProjectDbClient(storageRoot)
    await migrateApplicationDatabase(client)
    const futureBase = futureTestMigration()
    const verifiers = [
      { kind: 'column-exists', version: 1, table: 'Project', column: 'missingColumn' }
    ] as const
    const future = {
      ...futureBase,
      verifiers,
      checksum: checksumMigrationPayload(futureBase.id, futureBase.statements, verifiers)
    }

    await expect(
      migrateApplicationDatabaseWithManifest(client, [...MIGRATION_MANIFEST, future])
    ).rejects.toMatchObject({
      code: 'database_validation_failed',
      migrationId: '9997_test_suffix'
    })
  })

  it('adopts a pre-ledger database and then applies the full manifest suffix', async () => {
    storageRoot = await mkdtemp(join(tmpdir(), 'open-science-database-legacy-suffix-'))
    client = createProjectDbClient(storageRoot)
    await client.$executeRawUnsafe(`CREATE TABLE "Project" (
      "id" TEXT NOT NULL PRIMARY KEY,
      "name" TEXT NOT NULL,
      "description" TEXT NOT NULL DEFAULT '',
      "isExample" BOOLEAN NOT NULL DEFAULT false,
      "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      "updatedAt" DATETIME NOT NULL
    )`)
    await client.$executeRaw`
      INSERT INTO "Project" ("id", "name", "updatedAt")
      VALUES (${'legacy-project'}, ${'Preserved'}, ${new Date('2026-01-02T03:04:05Z')})
    `
    const future = futureTestMigration()

    await expect(
      migrateApplicationDatabaseWithManifest(client, [...MIGRATION_MANIFEST, future])
    ).resolves.toMatchObject({
      adoptedLegacy: true,
      applied: [
        '0001_runtime_schema_baseline',
        '0002_project_agent_context',
        '0003_granted_local_roots',
        '0004_review_assessment_snapshots',
        '0005_project_preview_state_owner_fk',
        '0006_database_domain_constraints',
        '0007_notification_attention_metadata',
        '0008_database_json_constraints',
        '0009_vision_evidence',
        '0010_compute_password_auth',
        '0011_cross_resource_tags',
        '0012_tag_ordering',
        '0013_session_projection',
        '0014_review_query_indexes',
        '0015_session_model_call_usage',
        '0016_compute_job_sensitive_data_encryption',
        '0017_agent_memory_project_scope',
        '0018_session_auxiliary_turn_usage',
        '0019_session_usage_attribution',
        '0020_compute_job_analysis_state',
        '0021_compute_job_analysis_constraints',
        '0022_memory_global_content_unique',
        '0023_compute_job_operation',
        '0024_compute_job_file_evidence',
        '0025_managed_file_version_foundation',
        '0026_compute_job_remote_cleanup',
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
        '0062_literature_collection_search',
        '9997_test_suffix'
      ],
      to: '9997_test_suffix'
    })
    await expect(
      client.project.findUniqueOrThrow({ where: { id: 'legacy-project' } })
    ).resolves.toMatchObject({ name: 'Preserved' })
  })

  it('rejects an extra current-shaped foreign key on another pre-ledger table', async () => {
    storageRoot = await mkdtemp(join(tmpdir(), 'open-science-database-unknown-suffix-fk-'))
    client = createProjectDbClient(storageRoot)
    const findingDdl = RUNTIME_SCHEMA_TABLE_DDL_BY_NAME.Finding
    const currentForeignKey = findingDdl.match(/(CONSTRAINT[\s\S]+)\n\);$/)?.[1]
    if (!currentForeignKey) throw new Error('Finding baseline FK fixture is unavailable.')
    await client.$executeRawUnsafe(findingDdl.replace(/\n\);$/, `,\n    ${currentForeignKey}\n);`))

    await expect(migrateApplicationDatabase(client)).rejects.toMatchObject({
      code: 'database_validation_failed',
      migrationId: '0001_runtime_schema_baseline',
      cause: {
        name: 'DatabaseValidationError',
        data: {
          kind: 'foreign-key-definition-mismatch',
          table: 'Finding'
        }
      }
    })
    await expect(
      client.$queryRaw<Array<{ name: string }>>`
        SELECT name FROM sqlite_schema
        WHERE name = '_open_science_migrations'
      `
    ).resolves.toEqual([])
  })

  it('migrates legacy Preview ownership while pruning orphan rows', async () => {
    storageRoot = await mkdtemp(join(tmpdir(), 'open-science-database-preview-owner-fk-'))
    client = createProjectDbClient(storageRoot)
    await client.$executeRawUnsafe(`CREATE TABLE "Project" (
      "id" TEXT NOT NULL PRIMARY KEY,
      "name" TEXT NOT NULL,
      "description" TEXT NOT NULL DEFAULT '',
      "isExample" BOOLEAN NOT NULL DEFAULT false,
      "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      "updatedAt" DATETIME NOT NULL
    )`)
    await client.$executeRawUnsafe(`CREATE TABLE "ProjectPreviewState" (
      "projectId" TEXT NOT NULL PRIMARY KEY,
      "panelState" TEXT NOT NULL,
      "activeItemId" TEXT,
      "items" TEXT NOT NULL DEFAULT '[]',
      "updatedAt" DATETIME NOT NULL
    )`)
    const updatedAt = new Date('2026-01-02T03:04:05Z')
    await client.$executeRaw`
      INSERT INTO "Project" ("id", "name", "updatedAt")
      VALUES (${'legacy-project'}, ${'Preserved'}, ${updatedAt})
    `
    await client.$executeRaw`
      INSERT INTO "ProjectPreviewState" (
        "projectId", "panelState", "activeItemId", "items", "updatedAt"
      ) VALUES
        (${'legacy-project'}, ${'open'}, NULL, ${'[]'}, ${updatedAt}),
        (${'orphan-project'}, ${'collapsed'}, NULL, ${'[]'}, ${updatedAt})
    `

    await expect(migrateApplicationDatabase(client)).resolves.toMatchObject({
      applied: expect.arrayContaining(['0005_project_preview_state_owner_fk'])
    })
    await expect(
      client.$queryRaw<Array<{ projectId: string }>>`
        SELECT "projectId" FROM "ProjectPreviewState" ORDER BY "projectId"
      `
    ).resolves.toEqual([{ projectId: 'legacy-project' }])
    await expect(
      client.$queryRawUnsafe<
        Array<{ table: string; from: string; to: string; on_delete: string; on_update: string }>
      >('PRAGMA foreign_key_list("ProjectPreviewState")')
    ).resolves.toContainEqual(
      expect.objectContaining({
        table: 'Project',
        from: 'projectId',
        to: 'id',
        on_delete: 'CASCADE',
        on_update: 'CASCADE'
      })
    )

    await client.project.delete({ where: { id: 'legacy-project' } })
    await expect(client.projectPreviewState.count()).resolves.toBe(0)
    await expect(
      client.projectPreviewState.create({
        data: { projectId: 'missing-project', panelState: 'collapsed', items: '[]' }
      })
    ).rejects.toThrow()
  })

  it('repairs preview ownership before resuming an adopted legacy migration', async () => {
    storageRoot = await mkdtemp(join(tmpdir(), 'open-science-database-preview-owner-adoption-'))
    client = createProjectDbClient(storageRoot)
    await createDatabaseAtMigration0005(client)
    await client.$executeRawUnsafe(`INSERT INTO "Project" (
        "id", "name", "updatedAt"
      ) VALUES ('legacy-project', 'Preserved', CURRENT_TIMESTAMP)`)
    await client.$executeRawUnsafe(`INSERT INTO "ProjectPreviewState" (
        "projectId", "panelState", "activeItemId", "items", "updatedAt"
      ) VALUES ('legacy-project', 'open', NULL, '[]', CURRENT_TIMESTAMP)`)

    await client.$executeRawUnsafe('PRAGMA foreign_keys = OFF')
    await client.$executeRaw`
      INSERT INTO "ProjectPreviewState" (
        "projectId", "panelState", "activeItemId", "items", "updatedAt"
      ) VALUES (
        ${'orphan-project'}, ${'collapsed'}, NULL, ${'[]'}, ${new Date('2026-01-02T03:04:05Z')}
      )
    `
    await client.$executeRawUnsafe('PRAGMA foreign_keys = ON')
    await client.$executeRawUnsafe('DROP TABLE "_open_science_migrations"')
    const computePasswordAuthIndex = MIGRATION_MANIFEST.findIndex(
      (migration) => migration.id === '0010_compute_password_auth'
    )
    expect(computePasswordAuthIndex).toBeGreaterThan(0)
    await expect(
      migrateApplicationDatabaseWithManifest(
        client,
        MIGRATION_MANIFEST.slice(0, computePasswordAuthIndex)
      )
    ).rejects.toMatchObject({
      code: 'database_validation_failed',
      migrationId: '0009_vision_evidence'
    })

    await expect(migrateApplicationDatabase(client)).resolves.toEqual({
      adoptedLegacy: false,
      applied: MIGRATION_MANIFEST.slice(computePasswordAuthIndex - 1).map(({ id }) => id),
      from: '0008_database_json_constraints',
      to: '0062_literature_collection_search'
    })
    await expect(
      client.$queryRaw<Array<{ projectId: string }>>`
        SELECT "projectId" FROM "ProjectPreviewState" ORDER BY "projectId"
      `
    ).resolves.toEqual([{ projectId: 'legacy-project' }])
    await expect(
      client.$queryRawUnsafe<Array<{ table: string }>>(
        'PRAGMA foreign_key_check("ProjectPreviewState")'
      )
    ).resolves.toEqual([])
  })
  it('blocks a database containing a migration from a newer application', async () => {
    storageRoot = await mkdtemp(join(tmpdir(), 'open-science-database-newer-'))
    client = createProjectDbClient(storageRoot)
    await migrateApplicationDatabase(client)
    await client.project.create({ data: { id: 'project-1', name: 'Preserved' } })
    await client.$executeRaw`
      INSERT INTO "_open_science_migrations" ("id", "checksum")
      VALUES (${'9999_future_schema'}, ${'f'.repeat(64)})
    `

    await expect(migrateApplicationDatabase(client)).rejects.toMatchObject({
      code: 'database_newer_than_app',
      retryable: false
    })
    await expect(client.project.count()).resolves.toBe(1)
  })

  it('blocks a migration history whose recorded baseline was changed', async () => {
    storageRoot = await mkdtemp(join(tmpdir(), 'open-science-database-checksum-'))
    client = createProjectDbClient(storageRoot)
    await migrateApplicationDatabase(client)
    await client.$executeRaw`
      UPDATE "_open_science_migrations"
      SET "checksum" = ${'0'.repeat(64)}
      WHERE "id" = ${'0001_runtime_schema_baseline'}
    `

    await expect(migrateApplicationDatabase(client)).rejects.toMatchObject({
      code: 'database_history_invalid',
      retryable: false
    })
  })

  it('blocks a required legacy backup when the database path is unavailable', async () => {
    storageRoot = await mkdtemp(join(tmpdir(), 'open-science-database-missing-backup-path-'))
    client = createProjectDbClient(storageRoot)
    await client.$executeRawUnsafe(`CREATE TABLE "Project" (
      "id" TEXT NOT NULL PRIMARY KEY,
      "name" TEXT NOT NULL,
      "description" TEXT NOT NULL DEFAULT '',
      "isExample" BOOLEAN NOT NULL DEFAULT false,
      "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      "updatedAt" DATETIME NOT NULL
    )`)

    await expect(migrateApplicationDatabase(client, { databasePath: '' })).rejects.toMatchObject({
      code: 'database_migration_failed',
      migrationId: '0001_runtime_schema_baseline'
    })
    await expect(
      client.$queryRaw<Array<{ name: string }>>`
        SELECT "name" FROM "sqlite_schema"
        WHERE "type" = 'table' AND "name" = '_open_science_migrations'
      `
    ).resolves.toEqual([])
  })

  it('adopts a pre-ledger database without losing existing projects', async () => {
    storageRoot = await mkdtemp(join(tmpdir(), 'open-science-database-legacy-'))
    client = createProjectDbClient(storageRoot)
    await client.$executeRawUnsafe(`CREATE TABLE "Project" (
      "id" TEXT NOT NULL PRIMARY KEY,
      "name" TEXT NOT NULL,
      "description" TEXT NOT NULL DEFAULT '',
      "isExample" BOOLEAN NOT NULL DEFAULT false,
      "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      "updatedAt" DATETIME NOT NULL
    )`)
    await client.$executeRaw`
      INSERT INTO "Project" ("id", "name", "updatedAt")
      VALUES (${'legacy-project'}, ${'Preserved'}, ${new Date('2026-01-02T03:04:05Z')})
    `

    await expect(migrateApplicationDatabase(client)).resolves.toMatchObject({
      adoptedLegacy: true,
      applied: [
        '0001_runtime_schema_baseline',
        '0002_project_agent_context',
        '0003_granted_local_roots',
        '0004_review_assessment_snapshots',
        '0005_project_preview_state_owner_fk',
        '0006_database_domain_constraints',
        '0007_notification_attention_metadata',
        '0008_database_json_constraints',
        '0009_vision_evidence',
        '0010_compute_password_auth',
        '0011_cross_resource_tags',
        '0012_tag_ordering',
        '0013_session_projection',
        '0014_review_query_indexes',
        '0015_session_model_call_usage',
        '0016_compute_job_sensitive_data_encryption',
        '0017_agent_memory_project_scope',
        '0018_session_auxiliary_turn_usage',
        '0019_session_usage_attribution',
        '0020_compute_job_analysis_state',
        '0021_compute_job_analysis_constraints',
        '0022_memory_global_content_unique',
        '0023_compute_job_operation',
        '0024_compute_job_file_evidence',
        '0025_managed_file_version_foundation',
        '0026_compute_job_remote_cleanup',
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
      ]
    })
    await expect(
      client.project.findUniqueOrThrow({ where: { id: 'legacy-project' } })
    ).resolves.toMatchObject({ name: 'Preserved', archivedAt: null })
  })

  it('repairs frozen pre-ledger ComputeJob columns without losing existing rows', async () => {
    storageRoot = await mkdtemp(join(tmpdir(), 'open-science-database-legacy-compute-job-'))
    client = createProjectDbClient(storageRoot)
    await client.$executeRawUnsafe(`CREATE TABLE "ComputeJob" (
      "id" TEXT NOT NULL PRIMARY KEY,
      "providerId" TEXT NOT NULL,
      "shape" TEXT NOT NULL,
      "sessionId" TEXT NOT NULL,
      "projectId" TEXT NOT NULL,
      "status" TEXT NOT NULL DEFAULT 'submitted',
      "intent" TEXT NOT NULL,
      "command" TEXT NOT NULL,
      "commandHash" TEXT NOT NULL,
      "environment" TEXT,
      "resourceRequest" TEXT,
      "inputManifest" TEXT,
      "outputManifest" TEXT,
      "harvestConfig" TEXT,
      "timeoutSeconds" INTEGER,
      "remoteWorkdir" TEXT,
      "remoteHandle" TEXT,
      "exitCode" INTEGER,
      "stdoutTail" TEXT,
      "stderrTail" TEXT,
      "errorCode" TEXT,
      "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      "submittedAt" DATETIME,
      "startedAt" DATETIME,
      "finishedAt" DATETIME,
      "harvestedAt" DATETIME
    )`)
    await client.$executeRaw`
      INSERT INTO "ComputeJob" (
        "id", "providerId", "shape", "sessionId", "projectId", "intent", "command",
        "commandHash", "status", "createdAt"
      ) VALUES (
        ${'legacy-job'}, ${'ssh:test'}, ${'direct_ssh'}, ${'legacy-session'},
        ${'legacy-project'}, ${'preserved intent'}, ${'echo ok'}, ${'hash123'},
        ${'submitted'}, ${new Date('2026-01-02T03:04:05Z')}
      )
    `

    await expect(migrateApplicationDatabase(client)).resolves.toMatchObject({
      adoptedLegacy: true,
      applied: MIGRATION_MANIFEST.map((migration) => migration.id)
    })
    await expect(
      client.computeJob.findUniqueOrThrow({ where: { id: 'legacy-job' } })
    ).resolves.toMatchObject({
      intent: 'preserved intent',
      lastPollError: null,
      harvestError: null,
      leftOnRemote: null,
      notifiedAt: null,
      notificationConsumedAt: null
    })
    await expect(verifyCurrentApplicationSchema(client)).resolves.toBeUndefined()
  })

  it('keeps explicitly retired Review and Finding columns after final verification', async () => {
    storageRoot = await mkdtemp(join(tmpdir(), 'open-science-database-retired-columns-'))
    client = createProjectDbClient(storageRoot)
    await createDatabaseAtMigration0005(client)
    await client.$executeRawUnsafe(
      `INSERT INTO "Project" ("id", "name", "updatedAt") VALUES ('legacy-project', 'Preserved', CURRENT_TIMESTAMP)`
    )
    await client.$executeRawUnsafe('ALTER TABLE "Review" ADD COLUMN "summary" TEXT')
    await client.$executeRawUnsafe('ALTER TABLE "Review" ADD COLUMN "checks" TEXT')
    await client.$executeRawUnsafe('ALTER TABLE "Review" ADD COLUMN "reasoning" TEXT')
    await client.$executeRawUnsafe('ALTER TABLE "Finding" ADD COLUMN "severity" TEXT')
    await client.$executeRaw`
      INSERT INTO "Review" (
        "id", "projectId", "sessionId", "turnMessageId", "updatedAt",
        "summary", "checks", "reasoning"
      ) VALUES (
        ${'legacy-review'}, ${'legacy-project'}, ${'legacy-session'}, ${'legacy-message'},
        ${new Date('2026-01-02T03:04:05Z')}, ${'retained summary'}, ${'retained checks'},
        ${'retained reasoning'}
      )
    `
    await client.$executeRaw`
      INSERT INTO "Finding" ("id", "reviewId", "severity")
      VALUES (${'legacy-finding'}, ${'legacy-review'}, ${'retained severity'})
    `
    await client.$executeRawUnsafe('ALTER TABLE "Project" DROP COLUMN "agentContext"')
    await client.$executeRawUnsafe('DROP TABLE "_open_science_migrations"')

    await expect(migrateApplicationDatabase(client)).resolves.toMatchObject({
      adoptedLegacy: true,
      applied: [
        '0001_runtime_schema_baseline',
        '0002_project_agent_context',
        '0003_granted_local_roots',
        '0004_review_assessment_snapshots',
        '0005_project_preview_state_owner_fk',
        '0006_database_domain_constraints',
        '0007_notification_attention_metadata',
        '0008_database_json_constraints',
        '0009_vision_evidence',
        '0010_compute_password_auth',
        '0011_cross_resource_tags',
        '0012_tag_ordering',
        '0013_session_projection',
        '0014_review_query_indexes',
        '0015_session_model_call_usage',
        '0016_compute_job_sensitive_data_encryption',
        '0017_agent_memory_project_scope',
        '0018_session_auxiliary_turn_usage',
        '0019_session_usage_attribution',
        '0020_compute_job_analysis_state',
        '0021_compute_job_analysis_constraints',
        '0022_memory_global_content_unique',
        '0023_compute_job_operation',
        '0024_compute_job_file_evidence',
        '0025_managed_file_version_foundation',
        '0026_compute_job_remote_cleanup',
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
      ]
    })
    await expect(migrateApplicationDatabase(client)).resolves.toMatchObject({ applied: [] })
    await expect(
      client.$queryRaw<
        Array<{ summary: string; checks: string; reasoning: string; severity: string }>
      >`
        SELECT "Review"."summary", "Review"."checks", "Review"."reasoning", "Finding"."severity"
        FROM "Review" JOIN "Finding" ON "Finding"."reviewId" = "Review"."id"
        WHERE "Review"."id" = 'legacy-review'
      `
    ).resolves.toEqual([
      {
        summary: 'retained summary',
        checks: 'retained checks',
        reasoning: 'retained reasoning',
        severity: 'retained severity'
      }
    ])
  })

  it('adopts the pre-ledger permission grant table emitted by v0.9 through v0.10', async () => {
    storageRoot = await mkdtemp(join(tmpdir(), 'open-science-database-legacy-permissions-'))
    client = createProjectDbClient(storageRoot)
    await client.$executeRawUnsafe(`CREATE TABLE "Project" (
      "id" TEXT NOT NULL PRIMARY KEY,
      "name" TEXT NOT NULL,
      "description" TEXT NOT NULL DEFAULT '',
      "isExample" BOOLEAN NOT NULL DEFAULT false,
      "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      "updatedAt" DATETIME NOT NULL
    )`)
    await client.$executeRawUnsafe(LEGACY_PERMISSION_GRANT_TABLE_DDL)
    await client.$executeRaw`
      INSERT INTO "Project" ("id", "name", "updatedAt")
      VALUES (${'legacy-project'}, ${'Preserved'}, ${new Date('2026-01-02T03:04:05Z')})
    `
    await client.$executeRaw`
      INSERT INTO "PermissionGrant" (
        "id", "capabilityKind", "capabilityKey", "scopeKind", "projectId", "fingerprint"
      ) VALUES (
        ${'legacy-grant'}, ${'execution'}, ${'exec:agent/shell'}, ${'project'},
        ${'legacy-project'}, ${'legacy-fingerprint'}
      )
    `

    await expect(migrateApplicationDatabase(client)).resolves.toMatchObject({
      adoptedLegacy: true,
      applied: [
        '0001_runtime_schema_baseline',
        '0002_project_agent_context',
        '0003_granted_local_roots',
        '0004_review_assessment_snapshots',
        '0005_project_preview_state_owner_fk',
        '0006_database_domain_constraints',
        '0007_notification_attention_metadata',
        '0008_database_json_constraints',
        '0009_vision_evidence',
        '0010_compute_password_auth',
        '0011_cross_resource_tags',
        '0012_tag_ordering',
        '0013_session_projection',
        '0014_review_query_indexes',
        '0015_session_model_call_usage',
        '0016_compute_job_sensitive_data_encryption',
        '0017_agent_memory_project_scope',
        '0018_session_auxiliary_turn_usage',
        '0019_session_usage_attribution',
        '0020_compute_job_analysis_state',
        '0021_compute_job_analysis_constraints',
        '0022_memory_global_content_unique',
        '0023_compute_job_operation',
        '0024_compute_job_file_evidence',
        '0025_managed_file_version_foundation',
        '0026_compute_job_remote_cleanup',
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
      ]
    })
    await expect(
      client.permissionGrant.findUniqueOrThrow({ where: { id: 'legacy-grant' } })
    ).resolves.toMatchObject({
      capabilityKind: 'execution',
      capabilityKey: 'exec:agent/shell',
      projectId: 'legacy-project'
    })
    await expect(verifyCurrentApplicationSchema(client)).resolves.toBeUndefined()
  })

  it('rejects a grouped legacy permission constraint with different semantics', async () => {
    storageRoot = await mkdtemp(join(tmpdir(), 'open-science-database-invalid-permissions-'))
    client = createProjectDbClient(storageRoot)
    await client.$executeRawUnsafe(
      LEGACY_PERMISSION_GRANT_TABLE_DDL.replace(
        '"qualifierValue" IS NULL) OR',
        '"qualifierValue" IS NOT NULL) OR'
      )
    )

    await expect(migrateApplicationDatabase(client)).rejects.toMatchObject({
      code: 'database_validation_failed',
      migrationId: '0001_runtime_schema_baseline',
      cause: {
        name: 'DatabaseValidationError',
        data: {
          kind: 'check-constraint-mismatch',
          table: 'PermissionGrant',
          constraint: 'PermissionGrant_qualifier_check',
          expected: expect.any(String),
          actual: expect.any(String)
        }
      }
    })
    await expect(
      client.$queryRaw<Array<{ name: string }>>`
        SELECT "name" FROM "sqlite_schema"
        WHERE "name" = '_open_science_migrations'
      `
    ).resolves.toEqual([])
  })

  it('adopts the equivalent legacy artifact input identity check before canonical rebuild', async () => {
    storageRoot = await mkdtemp(join(tmpdir(), 'open-science-database-legacy-input-check-'))
    client = createProjectDbClient(storageRoot)
    await client.$executeRawUnsafe(LEGACY_ARTIFACT_VERSION_INPUT_TABLE_DDL)

    await expect(migrateApplicationDatabase(client)).resolves.toMatchObject({
      adoptedLegacy: true,
      applied: [
        '0001_runtime_schema_baseline',
        '0002_project_agent_context',
        '0003_granted_local_roots',
        '0004_review_assessment_snapshots',
        '0005_project_preview_state_owner_fk',
        '0006_database_domain_constraints',
        '0007_notification_attention_metadata',
        '0008_database_json_constraints',
        '0009_vision_evidence',
        '0010_compute_password_auth',
        '0011_cross_resource_tags',
        '0012_tag_ordering',
        '0013_session_projection',
        '0014_review_query_indexes',
        '0015_session_model_call_usage',
        '0016_compute_job_sensitive_data_encryption',
        '0017_agent_memory_project_scope',
        '0018_session_auxiliary_turn_usage',
        '0019_session_usage_attribution',
        '0020_compute_job_analysis_state',
        '0021_compute_job_analysis_constraints',
        '0022_memory_global_content_unique',
        '0023_compute_job_operation',
        '0024_compute_job_file_evidence',
        '0025_managed_file_version_foundation',
        '0026_compute_job_remote_cleanup',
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
      ]
    })
    await expect(verifyCurrentApplicationSchema(client)).resolves.toBeUndefined()
    await expect(
      client.$queryRaw<Array<{ sql: string }>>`
        SELECT "sql" FROM "sqlite_schema"
        WHERE "type" = 'table' AND "name" = 'ArtifactVersionInput'
      `
    ).resolves.toEqual([
      {
        sql: expect.stringContaining(
          '"sourceArtifactVersionId" IS NULL AND "sourceUploadVersionId" IS NOT NULL'
        )
      }
    ])
  })

  it('describes an invalid legacy value without exposing its raw content', async () => {
    storageRoot = await mkdtemp(join(tmpdir(), 'open-science-database-invalid-value-'))
    client = createProjectDbClient(storageRoot)
    const sensitiveValue = 'Bearer customer-secret-value'
    await client.$executeRawUnsafe(`CREATE TABLE "FileOriginSession" (
      "projectId" TEXT NOT NULL,
      "sessionId" TEXT NOT NULL,
      "titleSnapshot" TEXT,
      "state" TEXT NOT NULL DEFAULT 'active',
      "deletedAt" DATETIME,
      "deletionOperationId" TEXT,
      "retainedReviewIdsJson" TEXT,
      "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      "updatedAt" DATETIME NOT NULL,
      PRIMARY KEY ("projectId", "sessionId")
    )`)
    await client.$executeRaw`
      INSERT INTO "FileOriginSession" (
        "projectId", "sessionId", "state", "updatedAt"
      ) VALUES (${'project-1'}, ${'session-1'}, ${sensitiveValue}, ${new Date('2026-01-02T03:04:05Z')})
    `

    let failure: unknown
    try {
      await migrateApplicationDatabase(client)
    } catch (error) {
      failure = error
    }
    expect(failure).toMatchObject({
      code: 'database_validation_failed',
      cause: {
        name: 'DatabaseValidationError',
        data: {
          kind: 'unsupported-value',
          table: 'FileOriginSession',
          column: 'state',
          expected: ['active', 'deleting', 'deleted'],
          actual: {
            type: 'string',
            length: sensitiveValue.length,
            sha256: expect.stringMatching(/^[0-9a-f]{64}$/)
          }
        }
      }
    })
    expect(String((failure as Error & { cause?: Error }).cause?.message)).not.toContain(
      sensitiveValue
    )
    expect(
      JSON.stringify((failure as Error & { cause?: { data?: unknown } }).cause?.data)
    ).not.toContain(sensitiveValue)
  })

  it('adopts the pre-ledger permission seed table from the final baseline', async () => {
    storageRoot = await mkdtemp(join(tmpdir(), 'open-science-database-permission-seed-'))
    client = createProjectDbClient(storageRoot)
    await client.$executeRawUnsafe(`CREATE TABLE "PermissionGrantSeed" (
      "id" TEXT NOT NULL PRIMARY KEY,
      "appliedAt" DATETIME NOT NULL
    )`)
    const appliedAt = new Date('2026-08-09T00:00:00.000Z')
    await client.$executeRaw`
      INSERT INTO "PermissionGrantSeed" ("id", "appliedAt")
      VALUES (${'global-customize-v1'}, ${appliedAt})
    `

    await expect(migrateApplicationDatabase(client)).resolves.toMatchObject({
      adoptedLegacy: true,
      applied: [
        '0001_runtime_schema_baseline',
        '0002_project_agent_context',
        '0003_granted_local_roots',
        '0004_review_assessment_snapshots',
        '0005_project_preview_state_owner_fk',
        '0006_database_domain_constraints',
        '0007_notification_attention_metadata',
        '0008_database_json_constraints',
        '0009_vision_evidence',
        '0010_compute_password_auth',
        '0011_cross_resource_tags',
        '0012_tag_ordering',
        '0013_session_projection',
        '0014_review_query_indexes',
        '0015_session_model_call_usage',
        '0016_compute_job_sensitive_data_encryption',
        '0017_agent_memory_project_scope',
        '0018_session_auxiliary_turn_usage',
        '0019_session_usage_attribution',
        '0020_compute_job_analysis_state',
        '0021_compute_job_analysis_constraints',
        '0022_memory_global_content_unique',
        '0023_compute_job_operation',
        '0024_compute_job_file_evidence',
        '0025_managed_file_version_foundation',
        '0026_compute_job_remote_cleanup',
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
      ]
    })
    await expect(
      client.permissionGrantSeed.findUniqueOrThrow({ where: { id: 'global-customize-v1' } })
    ).resolves.toEqual({ id: 'global-customize-v1', appliedAt })
    await expect(verifyCurrentApplicationSchema(client)).resolves.toBeUndefined()
  })

  it('retains one restorable snapshot after adopting a legacy database', async () => {
    storageRoot = await mkdtemp(join(tmpdir(), 'open-science-database-backup-'))
    const databasePath = join(storageRoot, 'open-science.db')
    const backupPath = `${databasePath}.before-0001_runtime_schema_baseline.backup`
    const backupEvents: unknown[] = []
    client = createProjectDbClient(storageRoot)
    await client.$executeRawUnsafe(`CREATE TABLE "Project" (
      "id" TEXT NOT NULL PRIMARY KEY,
      "name" TEXT NOT NULL,
      "description" TEXT NOT NULL DEFAULT '',
      "isExample" BOOLEAN NOT NULL DEFAULT false,
      "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      "updatedAt" DATETIME NOT NULL
    )`)
    await client.$executeRaw`
      INSERT INTO "Project" ("id", "name", "updatedAt")
      VALUES (${'legacy-project'}, ${'Preserved'}, ${new Date('2026-01-02T03:04:05Z')})
    `

    await expect(
      migrateApplicationDatabase(client, {
        databasePath,
        onBackupReady: (event) => {
          backupEvents.push(event)
          throw new Error('simulated backup diagnostic failure')
        }
      })
    ).resolves.toMatchObject({
      adoptedLegacy: true,
      applied: MIGRATION_MANIFEST.map(({ id }) => id)
    })
    expect(backupEvents).toEqual([
      {
        migrationId: '0001_runtime_schema_baseline',
        path: backupPath,
        reused: false
      }
    ])
    await expect(
      readdir(storageRoot).then((entries) =>
        entries.filter((entry) => entry.endsWith('.backup')).sort()
      )
    ).resolves.toEqual(['open-science.db.before-0001_runtime_schema_baseline.backup'])
    await expect(client.project.count()).resolves.toBe(1)

    const backupClient = new PrismaClient({
      datasources: { db: { url: `file:${backupPath.replaceAll('\\', '/')}` } }
    })
    try {
      await expect(
        backupClient.$queryRaw<Array<{ id: string; name: string }>>`
          SELECT "id", "name" FROM "Project" WHERE "id" = 'legacy-project'
        `
      ).resolves.toEqual([{ id: 'legacy-project', name: 'Preserved' }])
      await expect(
        backupClient.$queryRaw<Array<{ name: string }>>`
          SELECT "name" FROM "sqlite_schema" WHERE "name" = '_open_science_migrations'
        `
      ).resolves.toEqual([])
    } finally {
      await backupClient.$disconnect()
    }
  })

  it('rejects an unknown pre-ledger table without changing it', async () => {
    storageRoot = await mkdtemp(join(tmpdir(), 'open-science-database-unknown-'))
    client = createProjectDbClient(storageRoot)
    await client.$executeRawUnsafe(
      'CREATE TABLE "FutureApplicationTable" ("id" TEXT NOT NULL PRIMARY KEY, "value" TEXT)'
    )
    await client.$executeRaw`
      INSERT INTO "FutureApplicationTable" ("id", "value") VALUES (${'future-1'}, ${'keep-me'})
    `

    await expect(migrateApplicationDatabase(client)).rejects.toMatchObject({
      code: 'database_validation_failed',
      retryable: false
    })
    await expect(
      client.$queryRawUnsafe<Array<{ value: string }>>(
        'SELECT "value" FROM "FutureApplicationTable" WHERE "id" = \'future-1\''
      )
    ).resolves.toEqual([{ value: 'keep-me' }])
    await expect(
      client.$queryRawUnsafe<Array<{ name: string }>>(
        `SELECT "name" FROM "sqlite_schema" WHERE "name" = '_open_science_migrations'`
      )
    ).resolves.toEqual([])
  })

  it('reuses the original backup when a failed legacy migration is retried', async () => {
    storageRoot = await mkdtemp(join(tmpdir(), 'open-science-database-backup-retry-'))
    const databasePath = join(storageRoot, 'open-science.db')
    const backupEvents: Array<{ reused: boolean }> = []
    client = createProjectDbClient(storageRoot)
    await client.$executeRawUnsafe(
      'CREATE TABLE "FutureApplicationTable" ("id" TEXT NOT NULL PRIMARY KEY)'
    )
    const options = {
      databasePath,
      onBackupReady: (event: { reused: boolean }): void => {
        backupEvents.push(event)
      }
    }

    await expect(migrateApplicationDatabase(client, options)).rejects.toMatchObject({
      code: 'database_validation_failed'
    })
    await expect(migrateApplicationDatabase(client, options)).rejects.toMatchObject({
      code: 'database_validation_failed'
    })
    expect(backupEvents).toEqual([
      expect.objectContaining({ reused: false }),
      expect.objectContaining({ reused: true })
    ])
  })

  it('starts a new backup batch when a later migration is retried', async () => {
    storageRoot = await mkdtemp(join(tmpdir(), 'open-science-database-backup-partial-retry-'))
    const databasePath = join(storageRoot, 'open-science.db')
    const backupEvents: Array<{ migrationId: string; reused: boolean }> = []
    client = createProjectDbClient(storageRoot)
    await migrateApplicationDatabase(client)

    const firstId = '9998_test_batch_start'
    const firstStatements = [`UPDATE "Project" SET "name" = "name" WHERE 0`] as const
    const firstVerifiers = [{ kind: 'table-exists', version: 1, table: 'Project' }] as const
    const first = {
      id: firstId,
      statements: firstStatements,
      verifiers: firstVerifiers,
      checksum: checksumMigrationPayload(firstId, firstStatements, firstVerifiers),
      backupOnApply: 'required' as const,
      backupRetention: 'retain' as const
    }
    const secondId = '9999_test_batch_failure'
    const secondStatements = [
      `CREATE TABLE "MigrationSuffixProbe" ("id" TEXT NOT NULL PRIMARY KEY)`
    ] as const
    const secondVerifiers = [
      { kind: 'table-exists', version: 1, table: 'MissingMigrationSuffixProbe' }
    ] as const
    const second = {
      id: secondId,
      statements: secondStatements,
      verifiers: secondVerifiers,
      checksum: checksumMigrationPayload(secondId, secondStatements, secondVerifiers),
      backupOnApply: 'required' as const,
      backupRetention: 'retain' as const
    }
    const manifest = [...MIGRATION_MANIFEST, first, second]
    const options = {
      databasePath,
      onBackupReady: (event: { migrationId: string; reused: boolean }): void => {
        backupEvents.push(event)
      }
    }

    await expect(
      migrateApplicationDatabaseWithManifest(client, manifest, options)
    ).rejects.toMatchObject({ migrationId: secondId })
    await expect(
      migrateApplicationDatabaseWithManifest(client, manifest, options)
    ).rejects.toMatchObject({ migrationId: secondId })

    expect(backupEvents).toEqual([
      expect.objectContaining({ migrationId: firstId, reused: false }),
      expect.objectContaining({ migrationId: secondId, reused: false })
    ])
    await expect(
      client.$queryRaw<Array<{ id: string }>>`
        SELECT "id" FROM "_open_science_migrations" WHERE "id" = ${firstId}
      `
    ).resolves.toEqual([{ id: firstId }])
    await expect(
      readdir(storageRoot).then((entries) =>
        entries.filter((entry) => entry.endsWith('.backup')).sort()
      )
    ).resolves.toEqual([
      `open-science.db.before-${firstId}.backup`,
      `open-science.db.before-${secondId}.backup`
    ])
  })

  it('blocks migration when an existing backup is not a valid SQLite database', async () => {
    storageRoot = await mkdtemp(join(tmpdir(), 'open-science-database-invalid-backup-'))
    const databasePath = join(storageRoot, 'open-science.db')
    const backupPath = `${databasePath}.before-0001_runtime_schema_baseline.backup`
    client = createProjectDbClient(storageRoot)
    await client.$executeRawUnsafe(
      'CREATE TABLE "FutureApplicationTable" ("id" TEXT NOT NULL PRIMARY KEY)'
    )
    await writeFile(backupPath, 'not a SQLite database', 'utf8')

    await expect(migrateApplicationDatabase(client, { databasePath })).rejects.toMatchObject({
      code: 'database_migration_failed',
      migrationId: '0001_runtime_schema_baseline'
    })
    await expect(
      client.$queryRaw<Array<{ name: string }>>`
        SELECT "name" FROM "sqlite_schema"
        WHERE "name" = '_open_science_migrations'
      `
    ).resolves.toEqual([])
  })

  it('rejects a backup whose index contents fail SQLite integrity_check', async () => {
    storageRoot = await mkdtemp(join(tmpdir(), 'open-science-database-corrupt-index-backup-'))
    const databasePath = join(storageRoot, 'open-science.db')
    const backupPath = `${databasePath}.before-0001_runtime_schema_baseline.backup`
    client = createProjectDbClient(storageRoot)
    await client.$executeRawUnsafe(`CREATE TABLE "FutureApplicationTable" (
      "id" TEXT NOT NULL PRIMARY KEY,
      "leftValue" TEXT NOT NULL,
      "rightValue" TEXT NOT NULL
    )`)
    await client.$executeRawUnsafe(
      'CREATE INDEX "FutureApplicationTable_left_idx" ON "FutureApplicationTable"("leftValue")'
    )
    await client.$executeRawUnsafe(
      'CREATE INDEX "FutureApplicationTable_right_idx" ON "FutureApplicationTable"("rightValue")'
    )
    await client.$executeRaw`
      INSERT INTO "FutureApplicationTable" ("id", "leftValue", "rightValue")
      VALUES (${'one'}, ${'alpha'}, ${'zulu'}), (${'two'}, ${'beta'}, ${'yankee'})
    `
    await client.$executeRawUnsafe('VACUUM INTO ?', backupPath)

    // `PRAGMA writable_schema` applies per connection; cap the pool so the tamper below cannot
    // land on a different pooled connection than the pragma (flaky under coverage load).
    const backupWriter = new PrismaClient({
      datasources: { db: { url: `file:${backupPath.replaceAll('\\', '/')}?connection_limit=1` } }
    })
    try {
      const roots = await backupWriter.$queryRawUnsafe<Array<{ name: string; rootpage: bigint }>>(`
        SELECT "name", "rootpage" FROM "sqlite_schema"
        WHERE "name" IN (
          'FutureApplicationTable_left_idx',
          'FutureApplicationTable_right_idx'
        )
      `)
      const leftRoot = roots.find(
        ({ name }) => name === 'FutureApplicationTable_left_idx'
      )!.rootpage
      const rightRoot = roots.find(
        ({ name }) => name === 'FutureApplicationTable_right_idx'
      )!.rootpage
      await backupWriter.$executeRawUnsafe('PRAGMA writable_schema = ON')
      await backupWriter.$executeRawUnsafe(
        `UPDATE "sqlite_schema"
         SET "rootpage" = CASE "name"
           WHEN 'FutureApplicationTable_left_idx' THEN ?
           ELSE ?
         END
         WHERE "name" IN (
           'FutureApplicationTable_left_idx',
           'FutureApplicationTable_right_idx'
         )`,
        rightRoot,
        leftRoot
      )
      await backupWriter.$executeRawUnsafe('PRAGMA writable_schema = OFF')
    } finally {
      await backupWriter.$disconnect()
    }

    const backupReader = new PrismaClient({
      datasources: { db: { url: `file:${backupPath.replaceAll('\\', '/')}` } }
    })
    try {
      await expect(
        backupReader.$queryRawUnsafe<Array<{ quick_check: string }>>('PRAGMA quick_check')
      ).resolves.toEqual([{ quick_check: 'ok' }])
      const integrity =
        await backupReader.$queryRawUnsafe<Array<{ integrity_check: string }>>(
          'PRAGMA integrity_check'
        )
      expect(integrity).not.toEqual([{ integrity_check: 'ok' }])
    } finally {
      await backupReader.$disconnect()
    }

    const ready: unknown[] = []
    let failure: unknown
    try {
      await migrateApplicationDatabase(client, {
        databasePath,
        onBackupReady: (event) => ready.push(event)
      })
    } catch (error) {
      failure = error
    }
    expect(failure).toMatchObject({
      code: 'database_validation_failed',
      retryable: false,
      migrationId: '0001_runtime_schema_baseline'
    })
    expect((failure as Error).cause).toMatchObject({
      name: 'DatabaseValidationError',
      data: { kind: 'backup-integrity-check-failed' }
    })
    expect(ready).toEqual([])
  })

  it('compares backup contents with duplicate-row multiplicity', async () => {
    storageRoot = await mkdtemp(join(tmpdir(), 'open-science-database-duplicate-backup-row-'))
    const databasePath = join(storageRoot, 'open-science.db')
    const backupPath = `${databasePath}.before-0001_runtime_schema_baseline.backup`
    client = createProjectDbClient(storageRoot)
    await client.$executeRawUnsafe(`CREATE TABLE "FutureApplicationTable" (
      "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
      "value" TEXT NOT NULL
    )`)
    await client.$executeRaw`
      INSERT INTO "FutureApplicationTable" ("value") VALUES (${'preserved'})
    `
    await client.$executeRawUnsafe('VACUUM INTO ?', backupPath)
    await client.$executeRawUnsafe(`
      INSERT INTO "sqlite_sequence" ("name", "seq")
      SELECT "name", "seq" FROM "sqlite_sequence"
      WHERE "name" = 'FutureApplicationTable'
      LIMIT 1
    `)

    const ready: unknown[] = []
    let failure: unknown
    try {
      await migrateApplicationDatabase(client, {
        databasePath,
        onBackupReady: (event) => ready.push(event)
      })
    } catch (error) {
      failure = error
    }
    expect(failure).toMatchObject({
      code: 'database_validation_failed',
      retryable: false,
      migrationId: '0001_runtime_schema_baseline'
    })
    expect((failure as Error).cause).toMatchObject({
      name: 'DatabaseValidationError',
      data: { kind: 'backup-content-mismatch', table: 'sqlite_sequence' }
    })
    expect(ready).toEqual([])
  })

  it('blocks migration when an existing backup belongs to another database', async () => {
    storageRoot = await mkdtemp(join(tmpdir(), 'open-science-database-foreign-backup-'))
    const databasePath = join(storageRoot, 'open-science.db')
    const backupPath = `${databasePath}.before-0001_runtime_schema_baseline.backup`
    client = createProjectDbClient(storageRoot)
    await client.$executeRawUnsafe(`CREATE TABLE "Project" (
      "id" TEXT NOT NULL PRIMARY KEY,
      "name" TEXT NOT NULL,
      "description" TEXT NOT NULL DEFAULT '',
      "isExample" BOOLEAN NOT NULL DEFAULT false,
      "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      "updatedAt" DATETIME NOT NULL
    )`)
    await client.$executeRaw`
      INSERT INTO "Project" ("id", "name", "updatedAt")
      VALUES (${'source-project'}, ${'Source'}, ${new Date('2026-01-02T03:04:05Z')})
    `

    await client.$disconnect()
    client = undefined
    await copyFile(databasePath, backupPath)
    const foreignClient = new PrismaClient({
      datasources: { db: { url: `file:${backupPath.replaceAll('\\', '/')}` } }
    })
    try {
      await foreignClient.$executeRaw`
        UPDATE "Project" SET "id" = ${'foreign-project'}, "name" = ${'Foreign'}
        WHERE "id" = ${'source-project'}
      `
    } finally {
      await foreignClient.$disconnect()
    }
    client = createProjectDbClient(storageRoot)

    let failure: unknown
    try {
      await migrateApplicationDatabase(client, { databasePath })
    } catch (error) {
      failure = error
    }
    expect(failure).toMatchObject({
      code: 'database_validation_failed',
      retryable: false,
      migrationId: '0001_runtime_schema_baseline'
    })
    expect((failure as Error).cause).toMatchObject({
      name: 'DatabaseValidationError',
      data: { kind: 'backup-content-mismatch', table: 'Project' }
    })
    await expect(
      client.$queryRaw<Array<{ id: string; name: string }>>`
        SELECT "id", "name" FROM "Project"
      `
    ).resolves.toEqual([{ id: 'source-project', name: 'Source' }])
    await expect(
      client.$queryRaw<Array<{ name: string }>>`
        SELECT "name" FROM "sqlite_schema"
        WHERE "name" = '_open_science_migrations'
      `
    ).resolves.toEqual([])
  })

  it('leaves legacy data and the ledger untouched when backup creation fails', async () => {
    storageRoot = await mkdtemp(join(tmpdir(), 'open-science-database-backup-failure-'))
    const unavailableDatabasePath = join(storageRoot, 'missing', 'open-science.db')
    const temporaryBackupPath = `${unavailableDatabasePath}.before-0001_runtime_schema_baseline.backup.tmp`
    client = createProjectDbClient(storageRoot)
    await client.$executeRawUnsafe(`CREATE TABLE "Project" (
      "id" TEXT NOT NULL PRIMARY KEY,
      "name" TEXT NOT NULL,
      "description" TEXT NOT NULL DEFAULT '',
      "isExample" BOOLEAN NOT NULL DEFAULT false,
      "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      "updatedAt" DATETIME NOT NULL
    )`)
    await client.$executeRaw`
      INSERT INTO "Project" ("id", "name", "updatedAt")
      VALUES (${'legacy-project'}, ${'Preserved'}, ${new Date('2026-01-02T03:04:05Z')})
    `

    await expect(
      migrateApplicationDatabase(client, { databasePath: unavailableDatabasePath })
    ).rejects.toMatchObject({
      code: 'database_migration_failed',
      migrationId: '0001_runtime_schema_baseline'
    })
    await expect(
      client.$queryRaw<Array<{ id: string; name: string }>>`
        SELECT "id", "name" FROM "Project"
      `
    ).resolves.toEqual([{ id: 'legacy-project', name: 'Preserved' }])
    await expect(
      client.$queryRaw<Array<{ name: string }>>`
        SELECT "name" FROM "sqlite_schema"
        WHERE "name" = '_open_science_migrations'
      `
    ).resolves.toEqual([])
    await expect(access(temporaryBackupPath)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('deletes the migration-batch snapshot after a successful migration when requested', async () => {
    storageRoot = await mkdtemp(join(tmpdir(), 'open-science-database-retired-backup-'))
    const databasePath = join(storageRoot, 'open-science.db')
    const backupPath = `${databasePath}.before-0001_runtime_schema_baseline.backup`
    client = createProjectDbClient(storageRoot)
    await client.$executeRawUnsafe(`CREATE TABLE "Project" (
      "id" TEXT NOT NULL PRIMARY KEY,
      "name" TEXT NOT NULL,
      "description" TEXT NOT NULL DEFAULT '',
      "isExample" BOOLEAN NOT NULL DEFAULT false,
      "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      "updatedAt" DATETIME NOT NULL
    )`)
    await client.$executeRaw`
      INSERT INTO "Project" ("id", "name", "updatedAt")
      VALUES (${'legacy-project'}, ${'Preserved'}, ${new Date('2026-01-02T03:04:05Z')})
    `
    const retiredManifest = MIGRATION_MANIFEST.map((migration) => ({
      ...migration,
      backupOnApply: 'required' as const,
      backupRetention: 'delete-after-success' as const
    }))
    const ready: unknown[] = []
    const retired: unknown[] = []

    await migrateApplicationDatabaseWithManifest(client, retiredManifest, {
      databasePath,
      onBackupReady: (event) => ready.push(event),
      onBackupRetired: (event) => retired.push(event)
    })

    expect(ready).toEqual([
      {
        migrationId: '0001_runtime_schema_baseline',
        path: backupPath,
        reused: false
      }
    ])
    expect(retired).toEqual([{ migrationId: '0001_runtime_schema_baseline', path: backupPath }])
    await expect(access(backupPath)).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(
      client.$queryRaw<Array<{ id: string; name: string }>>`SELECT "id", "name" FROM "Project"`
    ).resolves.toEqual([{ id: 'legacy-project', name: 'Preserved' }])
  })
  it('adds Session replay state and selections directly after the released migrations', async () => {
    storageRoot = await mkdtemp(join(tmpdir(), 'session-replay-migration-'))
    client = createProjectDbClient(storageRoot)
    await createDatabaseAtReleasedManifest(client)
    await client.$executeRawUnsafe('DROP TABLE "SessionDiscussionSnapshot"')
    await client.$executeRawUnsafe('DROP TABLE "SessionReplayProgress"')
    await client.$executeRawUnsafe(
      `DELETE FROM "_open_science_migrations" WHERE id >= '0047_session_replay'`
    )
    await client.$executeRaw`INSERT INTO "Project" ("id", "name", "updatedAt") VALUES ('project', 'Project', CURRENT_TIMESTAMP)`
    const session = await client.session.create({
      omit: { parentSessionId: true },
      data: {
        id: 'ordinary',
        number: 1,
        projectId: 'project',
        title: 'Keep my conversation',
        status: 'idle',
        presentedStatus: 'idle',
        createdAtMs: 1,
        updatedAtMs: 2
      }
    })
    await expect(migrateApplicationDatabase(client)).resolves.toMatchObject({
      applied: [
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
    expect(await client.session.findUnique({ where: { id: 'ordinary' } })).toEqual({
      ...session,
      parentSessionId: null
    })
    await client.sessionReplayProgress.create({
      data: {
        projectId: 'project',
        sessionId: 'source',
        stateJson: '{"timeMs":42}',
        revision: 3
      }
    })
    await client.sessionDiscussionSnapshot.create({
      data: {
        id: 'selection',
        sourceProjectId: 'project',
        sourceSessionId: 'source',
        contextJson: '{"excerpt":"Saved selection"}'
      }
    })
    await expect(verifyCurrentApplicationSchema(client)).resolves.toBeUndefined()
    await expect(migrateApplicationDatabase(client)).resolves.toMatchObject({ applied: [] })
    expect(await client.sessionReplayProgress.findFirst()).toMatchObject({
      sessionId: 'source',
      revision: 3,
      updatedAt: expect.any(Date)
    })
    expect(await client.sessionDiscussionSnapshot.findFirst()).toMatchObject({
      sourceProjectId: 'project',
      sourceSessionId: 'source',
      createdAt: expect.any(Date),
      contextJson: '{"excerpt":"Saved selection"}'
    })
    // Existing Session rows intentionally restrict Project deletion.
    await client.session.delete({ where: { id: 'ordinary' } })
    await client.project.delete({ where: { id: 'project' } })
    expect(await client.sessionReplayProgress.count()).toBe(0)
    expect(await client.sessionDiscussionSnapshot.count()).toBe(0)
  })

  it('prunes historical retained backups to the newest two without deleting an unknown backup', async () => {
    storageRoot = await mkdtemp(join(tmpdir(), 'open-science-database-bounded-backups-'))
    const databasePath = join(storageRoot, 'open-science.db')
    const unknownBackupName = 'open-science.db.before-9999_future.backup'
    client = createProjectDbClient(storageRoot)
    await migrateApplicationDatabase(client, { databasePath })
    for (const migration of MIGRATION_MANIFEST) {
      await writeFile(`${databasePath}.before-${migration.id}.backup`, migration.id, 'utf8')
    }
    await writeFile(join(storageRoot, unknownBackupName), 'future', 'utf8')
    const retired: unknown[] = []

    await expect(
      migrateApplicationDatabase(client, {
        databasePath,
        verificationMode: 'fast',
        onBackupRetired: (event) => retired.push(event)
      })
    ).resolves.toMatchObject({ applied: [] })

    await expect(
      readdir(storageRoot).then((entries) =>
        entries.filter((entry) => entry.endsWith('.backup')).sort()
      )
    ).resolves.toEqual([
      ...MIGRATION_MANIFEST.slice(-2).map(({ id }) => `open-science.db.before-${id}.backup`),
      unknownBackupName
    ])
    expect(retired).toHaveLength(MIGRATION_MANIFEST.length - 2)
    expect(retired).toEqual(
      expect.arrayContaining(
        MIGRATION_MANIFEST.slice(0, -2).map((migration) =>
          expect.objectContaining({ migrationId: migration.id })
        )
      )
    )
  })

  it('does not report backup retirement when no backup exists', async () => {
    storageRoot = await mkdtemp(join(tmpdir(), 'open-science-database-no-retired-backup-'))
    const databasePath = join(storageRoot, 'open-science.db')
    const backupPath = `${databasePath}.before-0001_runtime_schema_baseline.backup`
    client = createProjectDbClient(storageRoot)
    await migrateApplicationDatabase(client, { databasePath })
    const retiredManifest = MIGRATION_MANIFEST.map((migration) => ({
      ...migration,
      backupOnApply: 'none' as const,
      backupRetention: 'delete-after-success' as const
    }))
    const retired: unknown[] = []

    await expect(
      migrateApplicationDatabaseWithManifest(client, retiredManifest, {
        databasePath,
        onBackupRetired: (event) => retired.push(event)
      })
    ).resolves.toMatchObject({ applied: [] })
    expect(retired).toEqual([])
    await expect(access(backupPath)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('reports retained backup pruning failure without blocking a valid database', async () => {
    storageRoot = await mkdtemp(join(tmpdir(), 'open-science-database-retirement-failure-'))
    const databasePath = join(storageRoot, 'open-science.db')
    const backupPath = `${databasePath}.before-0001_runtime_schema_baseline.backup`
    client = createProjectDbClient(storageRoot)
    await migrateApplicationDatabase(client, { databasePath })
    await mkdir(backupPath)
    await writeFile(join(backupPath, 'keep'), 'occupied', 'utf8')
    await writeFile(
      `${databasePath}.before-0022_memory_global_content_unique.backup`,
      'newer recovery snapshot',
      'utf8'
    )
    await writeFile(
      `${databasePath}.before-0025_managed_file_version_foundation.backup`,
      'newest recovery snapshot',
      'utf8'
    )
    const failures: unknown[] = []

    await expect(
      migrateApplicationDatabase(client, {
        databasePath,
        onBackupRetirementFailed: (event) => failures.push(event)
      })
    ).resolves.toMatchObject({ applied: [] })
    expect(failures).toEqual([
      expect.objectContaining({
        migrationId: '0001_runtime_schema_baseline',
        path: backupPath,
        error: expect.any(Error)
      })
    ])
    await expect(access(backupPath)).resolves.toBeUndefined()
  })

  it.each([
    ['view', `CREATE VIEW "future_project_view" AS SELECT "id" FROM "Project"`],
    [
      'trigger',
      `CREATE TRIGGER "future_project_trigger" AFTER INSERT ON "Project"
       BEGIN UPDATE "Project" SET "name" = "name" WHERE "id" = NEW."id"; END`
    ]
  ])('rejects an unknown legacy %s without dropping it', async (kind, ddl) => {
    storageRoot = await mkdtemp(join(tmpdir(), `open-science-database-${kind}-`))
    client = createProjectDbClient(storageRoot)
    await client.$executeRawUnsafe(`CREATE TABLE "Project" (
      "id" TEXT NOT NULL PRIMARY KEY,
      "name" TEXT NOT NULL,
      "description" TEXT NOT NULL DEFAULT '',
      "isExample" BOOLEAN NOT NULL DEFAULT false,
      "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      "updatedAt" DATETIME NOT NULL
    )`)
    await client.$executeRawUnsafe(ddl)

    await expect(migrateApplicationDatabase(client)).rejects.toMatchObject({
      code: 'database_validation_failed'
    })
    await expect(
      client.$queryRaw<Array<{ name: string }>>`
        SELECT "name" FROM "sqlite_schema" WHERE "type" = ${kind}
      `
    ).resolves.toHaveLength(1)
  })

  it('rejects a same-named index with the wrong uniqueness and columns', async () => {
    storageRoot = await mkdtemp(join(tmpdir(), 'open-science-database-index-parity-'))
    client = createProjectDbClient(storageRoot)
    await client.$executeRawUnsafe(`CREATE TABLE "UnreadTaskSession" (
      "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
      "sessionId" TEXT NOT NULL
    )`)
    await client.$executeRawUnsafe(
      `CREATE INDEX "UnreadTaskSession_sessionId_key" ON "UnreadTaskSession"("id")`
    )

    await expect(migrateApplicationDatabase(client)).rejects.toMatchObject({
      code: 'database_validation_failed'
    })
    await expect(
      client.$queryRaw<Array<{ count: bigint }>>`
        SELECT COUNT(*) AS "count" FROM "_open_science_migrations"
      `
    ).rejects.toThrow()
  })

  it('rejects a current column name with an incompatible storage definition', async () => {
    storageRoot = await mkdtemp(join(tmpdir(), 'open-science-database-column-parity-'))
    client = createProjectDbClient(storageRoot)
    await client.$executeRawUnsafe(`CREATE TABLE "Project" (
      "id" TEXT NOT NULL PRIMARY KEY,
      "name" INTEGER NOT NULL,
      "description" TEXT NOT NULL DEFAULT '',
      "isExample" BOOLEAN NOT NULL DEFAULT false,
      "archivedAt" DATETIME,
      "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      "updatedAt" DATETIME NOT NULL
    )`)

    await expect(migrateApplicationDatabase(client)).rejects.toMatchObject({
      code: 'database_validation_failed'
    })
  })

  it.each([
    ['inline CHECK', '"name" TEXT NOT NULL CHECK (length("name") > 0)'],
    ['inline UNIQUE', '"name" TEXT NOT NULL UNIQUE'],
    ['inline COLLATE', '"name" TEXT NOT NULL COLLATE NOCASE'],
    ['unnamed table CHECK', '"name" TEXT NOT NULL', 'CHECK (length("name") > 0)'],
    ['unnamed table UNIQUE', '"name" TEXT NOT NULL', 'UNIQUE ("name")']
  ])('rejects an extra legacy %s constraint', async (_kind, nameDefinition, tableConstraint?) => {
    storageRoot = await mkdtemp(join(tmpdir(), 'open-science-database-constraint-parity-'))
    client = createProjectDbClient(storageRoot)
    await client.$executeRawUnsafe(`CREATE TABLE "Project" (
      "id" TEXT NOT NULL PRIMARY KEY,
      ${nameDefinition},
      "description" TEXT NOT NULL DEFAULT '',
      "isExample" BOOLEAN NOT NULL DEFAULT false,
      "archivedAt" DATETIME,
      "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      "updatedAt" DATETIME NOT NULL${tableConstraint ? `, ${tableConstraint}` : ''}
    )`)

    await expect(migrateApplicationDatabase(client)).rejects.toMatchObject({
      code: 'database_validation_failed'
    })
    await expect(
      client.$queryRaw<Array<{ name: string }>>`
        SELECT "name" FROM "sqlite_schema" WHERE "name" = '_open_science_migrations'
      `
    ).resolves.toEqual([])
  })

  it('rejects unsupported legacy table options', async () => {
    storageRoot = await mkdtemp(join(tmpdir(), 'open-science-database-table-options-'))
    client = createProjectDbClient(storageRoot)
    await client.$executeRawUnsafe(`CREATE TABLE "Project" (
      "id" TEXT NOT NULL PRIMARY KEY,
      "name" TEXT NOT NULL,
      "description" TEXT NOT NULL DEFAULT '',
      "isExample" BOOLEAN NOT NULL DEFAULT false,
      "archivedAt" DATETIME,
      "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      "updatedAt" DATETIME NOT NULL
    ) WITHOUT ROWID`)

    await expect(migrateApplicationDatabase(client)).rejects.toMatchObject({
      code: 'database_validation_failed'
    })
  })

  it('rejects an unconsumed inline primary-key modifier', async () => {
    storageRoot = await mkdtemp(join(tmpdir(), 'open-science-database-column-modifier-'))
    client = createProjectDbClient(storageRoot)
    await client.$executeRawUnsafe(`CREATE TABLE "Project" (
      "id" TEXT NOT NULL PRIMARY KEY DESC,
      "name" TEXT NOT NULL,
      "description" TEXT NOT NULL DEFAULT '',
      "isExample" BOOLEAN NOT NULL DEFAULT false,
      "archivedAt" DATETIME,
      "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      "updatedAt" DATETIME NOT NULL
    )`)

    await expect(migrateApplicationDatabase(client)).rejects.toMatchObject({
      code: 'database_validation_failed'
    })
  })

  it('rolls back baseline schema changes when the ledger insert fails', async () => {
    storageRoot = await mkdtemp(join(tmpdir(), 'open-science-database-rollback-'))
    client = createProjectDbClient(storageRoot)
    await client.$executeRawUnsafe(`CREATE TABLE "_open_science_migrations" (
      "id" TEXT NOT NULL PRIMARY KEY,
      "checksum" TEXT NOT NULL CHECK ("checksum" = 'reject-insert'),
      "appliedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
    )`)

    await expect(migrateApplicationDatabase(client)).rejects.toMatchObject({
      code: 'database_validation_failed',
      retryable: false
    })
    await expect(
      client.$queryRaw<Array<{ name: string }>>`
        SELECT "name" FROM "sqlite_schema"
        WHERE "type" = 'table' AND "name" = 'Project'
      `
    ).resolves.toEqual([])
    await expect(
      client.$queryRaw<Array<{ count: bigint }>>`
        SELECT COUNT(*) AS "count" FROM "_open_science_migrations"
      `
    ).resolves.toEqual([{ count: 0n }])
  })

  it('refreshes stale heads and ManagedFile projections while upgrading the pre-managed schema', async () => {
    storageRoot = await mkdtemp(join(tmpdir(), 'open-science-database-current-adoption-'))
    client = createProjectDbClient(storageRoot)
    await createDatabaseAtReleasedManifest(
      client,
      manifestBefore('0025_managed_file_version_foundation')
    )
    await client.$executeRawUnsafe(`INSERT INTO "Project" ("id", "name", "updatedAt")
        VALUES ('project-1', 'Project', CURRENT_TIMESTAMP)`)
    await client.$executeRawUnsafe(`INSERT INTO "FileOriginSession" (
          "projectId", "sessionId", "updatedAt"
        ) VALUES ('project-1', 'session-1', CURRENT_TIMESTAMP)`)
    await client.$executeRawUnsafe(`INSERT INTO "ArtifactLineage" (
          "id", "projectId", "sessionId", "normalizedFilename", "filename", "updatedAt"
        ) VALUES (
          'artifact-1', 'project-1', 'session-1', 'report.md', 'report.md', CURRENT_TIMESTAMP
        )`)
    await client.$executeRawUnsafe(`INSERT INTO "ArtifactVersion" (
          "id", "artifactId", "versionNumber", "filename", "artifactRunId", "rootFrameId",
          "agentFrameId", "messageBranchId", "runtimeSegmentId", "promptMessageId", "state",
          "contentStorageKey", "evidenceStorageKey", "contentType", "sizeBytes", "checksum",
          "evidenceJson", "evidenceChecksum", "createdAt", "updatedAt"
        ) VALUES
          (
            'artifact-version-1', 'artifact-1', 1, 'report-v1.md', 'run-1', 'root-1',
            'agent-1', 'branch-1', 'segment-1', 'prompt-1', 'finalized',
            'artifacts/report-v1.md', 'evidence/report-v1.json', 'text/markdown', 10,
            '${'a'.repeat(64)}', '{}', '${'d'.repeat(64)}',
            '2026-08-18T00:00:00.000Z', CURRENT_TIMESTAMP
          ),
          (
            'artifact-version-2', 'artifact-1', 2, 'report-v2.md', 'run-2', 'root-2',
            'agent-2', 'branch-2', 'segment-2', 'prompt-2', 'finalized',
            'artifacts/report-v2.md', 'evidence/report-v2.json', 'text/markdown', 20,
            '${'b'.repeat(64)}', '{}', '${'e'.repeat(64)}',
            '2026-08-19T00:00:00.000Z', CURRENT_TIMESTAMP
          )`)
    await client.$executeRawUnsafe(`INSERT INTO "ManagedFile" (
          "source", "sourceFileId", "sourceVersionId", "checksum", "projectId", "sessionId",
          "displayName", "storageKey", "mimeType", "sizeBytes", "mtimeMs", "sortAtMs", "updatedAt"
        ) VALUES (
          'artifact', 'artifact-1', 'artifact-version-1', '${'a'.repeat(64)}',
          'project-1', 'session-1', 'report-v1.md', 'artifacts/report-v1.md',
          'text/markdown', 10, 1000, 1000, CURRENT_TIMESTAMP
        )`)
    await client.$executeRawUnsafe(`INSERT INTO "UploadFile" (
          "id", "projectId", "sessionId", "filename", "originalFilename", "updatedAt"
        ) VALUES (
          'upload-1', 'project-1', 'session-1', 'upload-v1.csv', 'dataset.csv', CURRENT_TIMESTAMP
        )`)
    await client.$executeRawUnsafe(`INSERT INTO "UploadVersion" (
          "id", "uploadFileId", "versionNumber", "state", "contentStorageKey",
          "filename", "originalFilename", "contentType", "sizeBytes", "checksum", "createdAt",
          "updatedAt"
        ) VALUES (
          'upload-version-1', 'upload-1', 1, 'ready', 'uploads/upload-v1.csv',
          'upload-v1.csv', 'dataset.csv', 'text/csv', 30, '${'c'.repeat(64)}',
          '2026-08-19T01:00:00.000Z', CURRENT_TIMESTAMP
        )`)
    await expect(migrateApplicationDatabase(client)).resolves.toEqual({
      adoptedLegacy: false,
      applied: [
        '0025_managed_file_version_foundation',
        '0026_compute_job_remote_cleanup',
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
      from: '0024_compute_job_file_evidence',
      to: '0062_literature_collection_search'
    })
    await expect(
      client.$queryRawUnsafe<Array<{ currentVersionId: string | null }>>(
        `SELECT "currentVersionId" FROM "ArtifactLineage" WHERE "id" = 'artifact-1'`
      )
    ).resolves.toEqual([{ currentVersionId: 'artifact-version-2' }])
    await expect(
      client.$queryRawUnsafe<Array<{ currentVersionId: string | null }>>(
        `SELECT "currentVersionId" FROM "UploadFile" WHERE "id" = 'upload-1'`
      )
    ).resolves.toEqual([{ currentVersionId: 'upload-version-1' }])
    await expect(
      client.$queryRawUnsafe<
        Array<{
          source: string
          sourceFileId: string
          sourceVersionId: string | null
          checksum: string | null
          displayName: string
          storageKey: string
        }>
      >(`SELECT "source", "sourceFileId", "sourceVersionId", "checksum", "displayName", "storageKey"
           FROM "ManagedFile" WHERE "projectId" = 'project-1' ORDER BY "source"`)
    ).resolves.toEqual([
      {
        source: 'artifact',
        sourceFileId: 'artifact-1',
        sourceVersionId: 'artifact-version-2',
        checksum: 'b'.repeat(64),
        displayName: 'report-v2.md',
        storageKey: 'artifacts/report-v2.md'
      },
      {
        source: 'upload',
        sourceFileId: 'upload-1',
        sourceVersionId: 'upload-version-1',
        checksum: 'c'.repeat(64),
        displayName: 'dataset.csv',
        storageKey: 'uploads/upload-v1.csv'
      }
    ])
  })

  it('replays an upstream suffix before adopting the canonical managed migration', async () => {
    storageRoot = await mkdtemp(join(tmpdir(), 'open-science-database-managed-prefix-'))
    client = createProjectDbClient(storageRoot)
    const visionEvidenceIndex = MIGRATION_MANIFEST.findIndex(
      (migration) => migration.id === '0009_vision_evidence'
    )
    expect(visionEvidenceIndex).toBeGreaterThan(0)
    await createDatabaseAtReleasedManifest(client, MIGRATION_MANIFEST.slice(0, visionEvidenceIndex))

    await expect(migrateApplicationDatabase(client)).resolves.toEqual({
      adoptedLegacy: false,
      applied: MIGRATION_MANIFEST.slice(
        MIGRATION_MANIFEST.findIndex(({ id }) => id === '0009_vision_evidence')
      ).map(({ id }) => id),
      from: '0008_database_json_constraints',
      to: '0062_literature_collection_search'
    })
    await expect(verifyCurrentApplicationSchema(client)).resolves.toBeUndefined()
  })

  it('upgrades the real upstream ledger and repairs VisionEvidence after the managed rebuild', async () => {
    storageRoot = await mkdtemp(join(tmpdir(), 'open-science-database-upstream-ledger-'))
    const databasePath = join(storageRoot, 'open-science.db')
    const backupPath = `${databasePath}.before-0025_managed_file_version_foundation.backup`
    client = createProjectDbClient(storageRoot)
    const upstreamManifest = manifestBefore('0025_managed_file_version_foundation')
    await createDatabaseAtReleasedManifest(client, upstreamManifest)
    await client.$executeRawUnsafe(
      `INSERT INTO "Project" ("id", "name", "updatedAt")
         VALUES ('project-1', 'Project', CURRENT_TIMESTAMP)`
    )
    await client.$executeRawUnsafe(`INSERT INTO "ComputeJob" (
        "id", "providerId", "shape", "sessionId", "projectId", "status", "intent", "command",
        "commandHash", "sensitiveDataEncrypted"
      ) VALUES (
        'compute-job-1', 'ssh:test', 'direct_ssh', 'session-1', 'project-1', 'queued',
        'protected job', 'ciphertext', 'command-hash', true
      )`)
    await client.$executeRawUnsafe(
      `INSERT INTO "FileOriginSession" ("projectId", "sessionId", "updatedAt")
         VALUES ('project-1', 'session-1', CURRENT_TIMESTAMP)`
    )
    await client.$executeRawUnsafe(
      `INSERT INTO "UploadFile" (
           "id", "projectId", "sessionId", "filename", "originalFilename", "updatedAt"
         ) VALUES (
           'upload-1', 'project-1', 'session-1', 'image.png', 'image.png', CURRENT_TIMESTAMP
         )`
    )
    await client.$executeRawUnsafe(
      `INSERT INTO "UploadVersion" (
           "id", "uploadFileId", "versionNumber", "state", "contentStorageKey", "filename",
           "originalFilename", "contentType", "sizeBytes", "checksum", "updatedAt"
         ) VALUES (
           'upload-version-1', 'upload-1', 1, 'ready', 'uploads/image.png', 'image.png',
           'image.png', 'image/png', 3, '${'a'.repeat(64)}', CURRENT_TIMESTAMP
         )`
    )
    await client.$executeRaw`
        INSERT INTO "VisionEvidence" (
          "id", "projectId", "sessionId", "sourceKind", "uploadVersionId", "imageChecksum",
          "mimeType", "extractorFingerprint", "evidenceSchemaVersion", "evidenceJson",
          "evidenceChecksum", "updatedAt"
        ) VALUES (
          ${'vision-1'}, ${'project-1'}, ${'session-1'}, ${'upload-version'},
          ${'upload-version-1'}, ${'b'.repeat(64)}, ${'image/png'}, ${'c'.repeat(64)},
          ${1}, ${'{}'}, ${'d'.repeat(64)}, ${new Date('2026-08-19T00:00:00.000Z')}
        )
      `
    await expect(migrateApplicationDatabase(client)).resolves.toEqual({
      adoptedLegacy: false,
      applied: [
        '0025_managed_file_version_foundation',
        '0026_compute_job_remote_cleanup',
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
      from: '0024_compute_job_file_evidence',
      to: '0062_literature_collection_search'
    })
    await expect(
      client.$queryRaw<Array<{ uploadVersionId: string }>>`
          SELECT "uploadVersionId" FROM "VisionEvidence" WHERE "id" = 'vision-1'
        `
    ).resolves.toEqual([{ uploadVersionId: 'upload-version-1' }])
    await expect(
      client.$queryRaw<Array<{ sensitiveDataEncrypted: boolean | null }>>`
          SELECT "sensitiveDataEncrypted" FROM "ComputeJob" WHERE "id" = 'compute-job-1'
        `
    ).resolves.toEqual([{ sensitiveDataEncrypted: true }])
    await expect(
      client.$queryRawUnsafe<Array<{ table: string }>>('PRAGMA foreign_key_check')
    ).resolves.toEqual([])
    await expect(verifyCurrentApplicationSchema(client)).resolves.toBeUndefined()
    await expect(
      client.$queryRawUnsafe<Array<{ id: string }>>(
        'SELECT "id" FROM "_open_science_migrations" ORDER BY "id"'
      )
    ).resolves.toEqual(MIGRATION_MANIFEST.map(({ id }) => ({ id })))
    await expect(access(backupPath)).resolves.toBeUndefined()

    await expect(migrateApplicationDatabase(client)).resolves.toMatchObject({ applied: [] })
    await expect(access(backupPath)).resolves.toBeUndefined()
  })

  it('rejects the unpublished Draft managed ledger without rewriting it', async () => {
    storageRoot = await mkdtemp(join(tmpdir(), 'open-science-database-draft-ledger-'))
    client = createProjectDbClient(storageRoot)
    const draftManifest = legacyDraftMigrationManifest()
    await createDatabaseAtReleasedManifest(client, draftManifest)

    await expect(migrateApplicationDatabase(client)).rejects.toMatchObject({
      code: 'database_history_invalid',
      migrationId: LEGACY_DRAFT_MANAGED_FILE_VERSION_FOUNDATION_ID
    })
    await expect(
      client.$queryRawUnsafe<Array<{ id: string; checksum: string }>>(
        'SELECT "id", "checksum" FROM "_open_science_migrations" ORDER BY "id"'
      )
    ).resolves.toEqual(draftManifest.map(({ id, checksum }) => ({ id, checksum })))
  })

  it('adapts replayed tables independently from migrations that have not run yet', async () => {
    storageRoot = await mkdtemp(join(tmpdir(), 'open-science-database-table-local-adapter-'))
    client = createProjectDbClient(storageRoot)
    await migrateApplicationDatabase(client)
    await removeComputePasswordAuthSchema(client)

    const adapted = await adaptMigrationOperationsForCurrentSchema(
      client,
      databaseJsonConstraintsMigration.operations
    )
    const table = (tableName: string): { columns: readonly string[] } => {
      const descriptor = adapted.operations
        .filter((operation) => operation.kind === 'rebuild-table-set')
        .flatMap((operation) => operation.tables)
        .find((candidate) => candidate.tableName === tableName)
      if (!descriptor) throw new Error(`Expected a descriptor for ${tableName}.`)
      return descriptor
    }

    expect(adapted.currentTableNames).toEqual(
      expect.arrayContaining(['ArtifactVersion', 'UploadVersion'])
    )
    expect(adapted.currentTableNames).not.toContain('ComputeHost')
    expect(table('ArtifactVersion').columns).toEqual(
      expect.arrayContaining(['originKind', 'basedOnVersionId', 'storageTag', 'storedFilename'])
    )
    expect(table('UploadVersion').columns).toEqual(
      expect.arrayContaining(['originKind', 'basedOnVersionId', 'storageTag', 'storedFilename'])
    )
    expect(table('ComputeHost').columns).not.toContain('authenticationMode')
  })

  it('batches schema introspection in verifyCurrentApplicationSchema into a bounded query set', async () => {
    storageRoot = await mkdtemp(join(tmpdir(), 'open-science-database-batched-verify-'))
    client = createProjectDbClient(storageRoot)
    await migrateApplicationDatabase(client)

    const executedQueries: string[] = []
    const originalQuery = migrationSqlExecutor.query
    vi.spyOn(migrationSqlExecutor, 'query').mockImplementation((db, sql, ...values) => {
      executedQueries.push(sql)
      return originalQuery(db, sql, ...values)
    })

    await expect(verifyCurrentApplicationSchema(client)).resolves.toBeUndefined()

    expect(executedQueries.length).toBeLessThanOrEqual(12)
    expect(executedQueries.some((sql) => sql.includes('pragma_table_info('))).toBe(true)
    expect(executedQueries.some((sql) => sql.includes('pragma_foreign_key_list('))).toBe(true)
    expect(executedQueries.some((sql) => sql.includes('pragma_index_list('))).toBe(true)
    expect(executedQueries.some((sql) => sql.includes('pragma_index_info('))).toBe(true)
    expect(executedQueries.filter((sql) => sql === 'PRAGMA integrity_check')).toHaveLength(1)
    expect(executedQueries.filter((sql) => sql === 'PRAGMA foreign_key_check')).toHaveLength(1)
  })

  it('skips full-database scans on fast getProjectDbClient reopen while honoring explicit full mode', async () => {
    storageRoot = await mkdtemp(join(tmpdir(), 'open-science-database-fast-reopen-'))
    const initialQueries: string[] = []
    const reopenQueries: string[] = []
    const explicitFullQueries: string[] = []
    const originalQuery = migrationSqlExecutor.query
    let bucket = initialQueries
    vi.spyOn(migrationSqlExecutor, 'query').mockImplementation((db, sql, ...values) => {
      bucket.push(sql)
      return originalQuery(db, sql, ...values)
    })

    try {
      await getProjectDbClient(storageRoot)
      await disconnectProjectDbClient()

      expect(initialQueries).toContain('PRAGMA integrity_check')
      expect(initialQueries).toContain('PRAGMA foreign_key_check')
      expect(initialQueries.some((sql) => sql.includes('FROM "ArtifactLineage"'))).toBe(true)

      bucket = reopenQueries
      const onCompatibilityVerified = vi.fn()
      const onCompleted = vi.fn()
      await getProjectDbClient(storageRoot, { onCompatibilityVerified, onCompleted })
      await disconnectProjectDbClient()

      expect(onCompatibilityVerified).toHaveBeenCalledWith({
        sqliteVersion: expect.stringMatching(/^\d+\.\d+\.\d+$/)
      })
      expect(onCompleted).toHaveBeenCalledWith(
        expect.objectContaining({ applied: [], adoptedLegacy: false })
      )
      expect(reopenQueries.length).toBeLessThanOrEqual(10)
      expect(reopenQueries).not.toContain('PRAGMA integrity_check')
      expect(reopenQueries).not.toContain('PRAGMA foreign_key_check')
      expect(reopenQueries.some((sql) => sql.includes('FROM "ArtifactLineage"'))).toBe(false)

      bucket = explicitFullQueries
      await getProjectDbClient(storageRoot, { verificationMode: 'full' })

      expect(explicitFullQueries).toContain('PRAGMA integrity_check')
      expect(explicitFullQueries).toContain('PRAGMA foreign_key_check')
      expect(explicitFullQueries.some((sql) => sql.includes('FROM "ArtifactLineage"'))).toBe(true)
    } finally {
      await disconnectProjectDbClient()
    }
  })

  it('runs full integrity verification in fast mode when migrations run or legacy schema is adopted', async () => {
    storageRoot = await mkdtemp(join(tmpdir(), 'open-science-database-fast-pending-'))
    const databasePath = join(storageRoot, 'open-science.db')
    client = createProjectDbClient(storageRoot)
    const previousManifest = MIGRATION_MANIFEST.slice(0, -1)
    await createDatabaseAtReleasedManifest(client, previousManifest)

    const appliedRunQueries: string[] = []
    const originalQuery = migrationSqlExecutor.query
    vi.spyOn(migrationSqlExecutor, 'query').mockImplementation((db, sql, ...values) => {
      appliedRunQueries.push(sql)
      return originalQuery(db, sql, ...values)
    })

    const appliedResult = await migrateApplicationDatabase(client, {
      databasePath,
      verificationMode: 'fast'
    })
    expect(appliedResult.applied).toEqual([MIGRATION_MANIFEST.at(-1)!.id])
    expect(appliedRunQueries).toContain('PRAGMA integrity_check')
    expect(appliedRunQueries).toContain('PRAGMA foreign_key_check')
    expect(appliedRunQueries.some((sql) => sql.includes('FROM "ArtifactLineage"'))).toBe(true)
    await client.$disconnect()
    client = undefined

    const legacyRoot = await mkdtemp(join(tmpdir(), 'open-science-database-fast-legacy-'))
    const legacySeed = createProjectDbClient(legacyRoot)
    try {
      await legacySeed.$executeRawUnsafe(`CREATE TABLE "Project" (
        "id" TEXT NOT NULL PRIMARY KEY,
        "name" TEXT NOT NULL,
        "description" TEXT NOT NULL DEFAULT '',
        "isExample" BOOLEAN NOT NULL DEFAULT false,
        "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        "updatedAt" DATETIME NOT NULL
      )`)
      await legacySeed.$disconnect()

      appliedRunQueries.length = 0
      await getProjectDbClient(legacyRoot)
      expect(appliedRunQueries).toContain('PRAGMA integrity_check')
      expect(appliedRunQueries).toContain('PRAGMA foreign_key_check')
      expect(appliedRunQueries.some((sql) => sql.includes('FROM "ArtifactLineage"'))).toBe(true)
    } finally {
      await disconnectProjectDbClient()
      await legacySeed.$disconnect().catch(() => undefined)
      await rm(legacyRoot, { force: true, recursive: true })
    }
  })

  it('retries the final migration until its data audit succeeds', async () => {
    storageRoot = await mkdtemp(join(tmpdir(), 'open-science-final-audit-retry-'))
    client = createProjectDbClient(storageRoot)
    await createDatabaseAtReleasedManifest(
      client,
      manifestBefore('0062_literature_collection_search')
    )
    await client.$executeRaw`INSERT INTO FileOriginSession (projectId, sessionId, updatedAt)
      VALUES ('p', 's', CURRENT_TIMESTAMP)`
    await client.$executeRaw`INSERT INTO UploadFile
      (id, projectId, sessionId, filename, originalFilename, updatedAt)
      VALUES ('u', 'p', 's', 'f', 'f', CURRENT_TIMESTAMP)`
    await client.$executeRaw`INSERT INTO UploadVersion
      (id, uploadFileId, versionNumber, state, contentStorageKey, filename, originalFilename,
       sizeBytes, checksum, updatedAt)
      VALUES ('v', 'u', 1, 'staging', 'key', 'f', 'f', 1, 'checksum', CURRENT_TIMESTAMP)`
    await client.$executeRaw`UPDATE UploadFile SET currentVersionId = 'v' WHERE id = 'u'`

    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        await expect(getProjectDbClient(storageRoot)).rejects.toMatchObject({
          code: 'database_validation_failed',
          cause: { message: expect.stringContaining('upload-head') }
        })
        expect(
          await client.$queryRaw`SELECT id FROM _open_science_migrations ORDER BY id DESC LIMIT 1`
        ).toEqual([{ id: '0061_team_literature_links' }])
      }
      // An operator repairing data must preserve the old snapshot separately so the new
      // pre-migration backup can match the repaired database.
      const snapshot = join(
        storageRoot,
        'open-science.db.before-0062_literature_collection_search.backup'
      )
      await rename(snapshot, snapshot + '.before-repair')
      await client.$executeRaw`UPDATE UploadVersion SET state = 'ready' WHERE id = 'v'`
      await getProjectDbClient(storageRoot)
      expect(
        await client.$queryRaw`SELECT id FROM _open_science_migrations WHERE id = '0062_literature_collection_search'`
      ).toHaveLength(1)
    } finally {
      await disconnectProjectDbClient()
    }
  })

  it('rejects a partial unique index with the wrong predicate on full and fast opens', async () => {
    storageRoot = await mkdtemp(join(tmpdir(), 'open-science-partial-index-drift-'))
    client = createProjectDbClient(storageRoot)
    await migrateApplicationDatabase(client)
    await client.$executeRawUnsafe('DROP INDEX "MemoryEntry_global_contentKey_key"')
    await client.$executeRawUnsafe(
      'CREATE UNIQUE INDEX "MemoryEntry_global_contentKey_key" ON "MemoryEntry"("contentKey") WHERE "projectId" IS NOT NULL'
    )
    for (const verificationMode of ['full', 'fast'] as const) {
      await expect(migrateApplicationDatabase(client, { verificationMode })).rejects.toMatchObject({
        code: 'database_validation_failed',
        cause: {
          data: {
            kind: 'index-definition-mismatch',
            constraint: 'MemoryEntry_global_contentKey_key'
          }
        }
      })
    }
  })

  it('detects external schema drift and FTS tampering even on fast cold startup', async () => {
    storageRoot = await mkdtemp(join(tmpdir(), 'open-science-database-fast-drift-'))
    const databasePath = join(storageRoot, 'open-science.db')
    client = createProjectDbClient(storageRoot)
    await migrateApplicationDatabase(client, { databasePath })

    await client.$executeRawUnsafe('CREATE TABLE "RogueDriftTable" ("id" TEXT PRIMARY KEY)')
    await client.$disconnect()
    client = undefined

    try {
      await expect(getProjectDbClient(storageRoot)).rejects.toMatchObject({
        code: 'database_validation_failed',
        cause: {
          data: {
            kind: 'unexpected-tables',
            actual: ['RogueDriftTable']
          }
        }
      })
    } finally {
      await disconnectProjectDbClient()
    }

    client = createProjectDbClient(storageRoot)
    await client.$executeRawUnsafe('DROP TABLE "RogueDriftTable"')
    await client.$executeRawUnsafe(
      `INSERT INTO "MemoryEntryFts"("MemoryEntryFts", "rank") VALUES('secure-delete', 0)`
    )
    await expect(
      migrateApplicationDatabase(client, { databasePath, verificationMode: 'fast' })
    ).rejects.toMatchObject({
      code: 'database_validation_failed'
    })
  })
})
