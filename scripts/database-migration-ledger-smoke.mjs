/* eslint-disable @typescript-eslint/explicit-function-return-type */

import { join } from 'node:path'
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises'

import { PrismaClient } from '@prisma/client'

const BASELINE_ID = '0001_runtime_schema_baseline'
const BASELINE_CHECKSUM = 'e29d0483786c3ed2e1c9cd358369b254a54ccf54213931c5ef71a8fd4e161525'
const EXPECTED_MIGRATION_LEDGER = [
  { id: BASELINE_ID, checksum: BASELINE_CHECKSUM },
  {
    id: '0002_project_agent_context',
    checksum: 'f3b29cf4543d1739a0cd211ddea172dcfd18aa9d7c8f94d520913ab88cb977c6'
  },
  {
    id: '0003_granted_local_roots',
    checksum: '3bc5e32cdf7f793771d22fe3027f082c1ba8e3a5e4decab37bd0c92c7928bfc7'
  },
  {
    id: '0004_review_assessment_snapshots',
    checksum: '03422aa2279cbbe4d26cee14f7cd1d17dcce54243ddad8981e760b61ad87214f'
  },
  {
    id: '0005_project_preview_state_owner_fk',
    checksum: '09a04241d1ff56a81ec574dc0259db4f689503cf641094b9c197eda8a82cd631'
  },
  {
    id: '0006_database_domain_constraints',
    checksum: '3cb84b96954d412b7d68bf3b2b21a5de8ad428b1e6b5d57c69919118e660b904'
  },
  {
    id: '0007_notification_attention_metadata',
    checksum: 'fad3ef7da9f26b7d6da2321ca44674d5c96238ab65515714b51dfe76df7fe10a'
  },
  {
    id: '0008_database_json_constraints',
    checksum: 'c4e978ff2a0176b61cf9d07f80a521c5444ec716d11804c6d26b9d8757766423'
  },
  {
    id: '0009_vision_evidence',
    checksum: 'ac24cc106a57fbd5560231b14a292274ebc586344ceb363c2953f4ebb6d01d19'
  },
  {
    id: '0010_compute_password_auth',
    checksum: '351de2963203b618a4f9379ed4daaa7a187579e0c4183d92b9c50ecdf989c2a5'
  },
  {
    id: '0011_cross_resource_tags',
    checksum: 'fd269c67c41caf4b0863d04564165a0373737817c5ec742a3160739324e1d3c1'
  },
  {
    id: '0012_tag_ordering',
    checksum: '2cbc89454c8642d65806366add598ef4547fb7f513e04c267d1ad0274a472e2f'
  },
  {
    id: '0013_session_projection',
    checksum: '00054ba3c572066bfec22f6043cae26900277c90ab68d9cae2f1acbb5a25a7fd'
  },
  {
    id: '0014_review_query_indexes',
    checksum: 'bdb9bd9a3acd807d651a944f64330e11fa01306f0b8d95c08e8114de15a4046c'
  },
  {
    id: '0015_session_model_call_usage',
    checksum: '84f09b9d29ee3ce9ea82ce73ded6a866c20330586932afc0626975faa462a875'
  },
  {
    id: '0016_compute_job_sensitive_data_encryption',
    checksum: 'b8cf55e358a0a99ad38b412c9e460560c79be4707c0906bc8d90c5c151cf9e3f'
  },
  {
    id: '0017_agent_memory_project_scope',
    checksum: '0e27d60b24a623fd0b080266be42e4560ad7dd4188c93b081ee94a655c800ba9'
  },
  {
    id: '0018_session_auxiliary_turn_usage',
    checksum: 'ceb7280f5f87150c99c5807bf88353ed0fa2b589f8c862fc62e4d2a81e2a01fc'
  },
  {
    id: '0019_session_usage_attribution',
    checksum: 'c505fe7e55e8428d29e8506ad305c04fd46d8def53385a1f7839fba21047ab9d'
  },
  {
    id: '0020_compute_job_analysis_state',
    checksum: 'b2bc8f9fd195a08a27af0e6ed2c78e0425002341ce1261952014130da1ea1a8d'
  },
  {
    id: '0021_compute_job_analysis_constraints',
    checksum: 'e842f932594ee6f4e250befc7f2e7966a680f556ca908bea2b61a9c45752f270'
  },
  {
    id: '0022_memory_global_content_unique',
    checksum: '0f02a6cace6991db4377da8a2f8d52dad221cb2fede595bf11bab90c64737ac8'
  },
  {
    id: '0023_compute_job_operation',
    checksum: 'c625e336996c7dd1eba64da8ccd306104ccd68cf219e60ee2c3889749f86b079'
  },
  {
    id: '0024_compute_job_file_evidence',
    checksum: '438500a5ce6a1069ecc353c8fa60549dacf6d2eef6a0f572571b7261ea3a88bb'
  },
  {
    id: '0025_managed_file_version_foundation',
    checksum: 'e6f5810debdccba77634ed6a1baeab72d6bb1ff34b56ae5766e01ff4489f33c1'
  },
  {
    id: '0026_compute_job_remote_cleanup',
    checksum: 'c9c0dff928daa4eafe5b8910c4202ddba83f740e92cb243a4fa0dc8e323cba7b'
  },
  {
    id: '0027_project_session_defaults',
    checksum: 'af7f3740a6032de71789e25567ee6605f961ee0dea3b89df2b47f9a589e738c7'
  },
  {
    id: '0028_database_numeric_and_null_constraints',
    checksum: '7ee2e3ec746080d5e1bedcddaea5ded1b080d8bcbc8ec59ed4139ff8c5e5de4a'
  },
  {
    id: '0029_compute_host_execution_mode',
    checksum: 'cb99c71c85d5632a42a06a9de0659f67874a9e347af5ca0aa41925d27146c49d'
  },
  {
    id: '0030_literature_foundation',
    checksum: '0f432ea09aec2d7edbd9834a4f2c38dd6bc4870cd4ff01d4ea4899b3e66dc5e2'
  },
  {
    id: '0031_project_archive_revision',
    checksum: '77d0476e02c6993e54772e2a17908b62a6998c540c56d826a691fe358ac1093a'
  },
  {
    id: '0032_permission_approval_summary',
    checksum: '84b4035c8bd97ac41a7d08e630b6af9205cff6012e1ae02e5e9dbaaf25979c66'
  },
  {
    id: '0033_compute_job_harvest_retry',
    checksum: 'd248c3aeb6db69b95e1fc5706ebc01146b841bd3e5c5c2c5900312d3ba9e40e6'
  },
  {
    id: '0034_background_result_delivery',
    checksum: '953cae3e1f08b2a8eb6df5a28cc953d9826d1233f724c7ca18c6275eb4afc89e'
  },
  {
    id: '0035_literature_pdf_provenance',
    checksum: '845bac28883bb211cd202633ddab969a8bc2c892b1cc57ab7b8a45c3aaf2c036'
  },
  {
    id: '0036_content_verification_observation',
    checksum: '79b45da6421bbbc2962de6106189c50ff19bef219a7310800a669ec1ebad64a4'
  },
  {
    id: '0037_literature_inbox_integrity',
    checksum: 'b491ca823e4c79564cef7cefeeb555d1534c7e5bb676bdd228158fc4c7d4ddca'
  },
  {
    id: '0038_literature_search_text',
    checksum: '00ae0d9f8f84e7334563a423f0aa9eef90ff33f7e24af91d30e6eb10aad4f1b1'
  },
  {
    id: '0039_literature_metadata_commit_receipt',
    checksum: '2d78a9270e8d861a9c8613106143888ea8a029878d5e553098c3729a42d95ffb'
  },
  {
    id: '0040_literature_collection_revision',
    checksum: 'ba19650afd09b7a52d317ad51361b0e68b4e105c6a55cdc88d0e9c04760e3bfa'
  },
  {
    id: '0041_bookmarks',
    checksum: '354ae9a44e2888b569c7d72af95f8f0f896ec2b9d0dc01c02c078e8904d2a755'
  },
  {
    id: '0042_classification_usage',
    checksum: '6a8af623d08c6763e58672354f4333114ec11cd0434eb7c39ad83b9ff7301460'
  },
  {
    id: '0043_pdf_annotations',
    checksum: 'e2a130e8e9c705e84b3137c824665cae2387a7cbdb0a116b3bd0ef379a4a787c'
  },
  {
    id: '0044_literature_smart_collections',
    checksum: '70145960069e95e1c7894bf18e5bbbd7d96bb51cf192d61c9f85688e0af2fdf3'
  },
  {
    id: '0045_literature_smart_pause_run',
    checksum: '04e286e7cfb90cf3cdb1045bb5f8191b7b4edee0fc272c4b042910314485de68'
  },
  {
    id: '0046_journal_attributes',
    checksum: '6faaa28accbf9297ba56586f0fa647adfca287a92d2bed7b08218323142d0992'
  },
  {
    id: '0047_session_replay',
    checksum: 'f76aff6bd97c42cabd744f87f0c37241259ffb1c45c5feef2a3643babcef2f91'
  },
  {
    id: '0048_pdf_annotation_sharing',
    checksum: '4d346933fd6779e0e7b15e1c51bb97043690230b40d29fb2d7c9dacc19f25e52'
  },
  {
    id: '0049_pascalcase_table_names',
    checksum: 'ed46c378adfcd3e7f0f0d434797a4e775121fa6fce021a4c89b19f2c383b91ad'
  },
  {
    id: '0050_literature_translation',
    checksum: 'ae3a17741c698765b69e4d651dffea6b46e3e06d5e7e6dce92aefa96a1d6337f'
  },
  {
    id: '0051_literature_reading_status',
    checksum: 'a32ab5f82ae8a11fe74860f5020f8f5e2b8747d19c3935773cfbf8c8f933fe0a'
  },
  {
    id: '0052_literature_personal_note_search',
    checksum: '0866849a77e3e3ddc3f084a89de6e57a8197519a365a3a2b4ae08cdf405e65b6'
  },
  {
    id: '0053_literature_doi_identity',
    checksum: '37c0bf2052799a6bdc2417d137a473b7d89f02a7826bf2dc253c3b6a376d7095'
  },
  {
    id: '0054_slurm_job_reliability',
    checksum: '1525c308d5403411490596cf7ad4e03a2fc9ae7ee43adf6d3622d0b17d97319b'
  },
  {
    id: '0055_session_discussion_parent',
    checksum: '8fc258c3f41f8ce14ad74a58cde8aa53c93bf312a251f6345174b5d06bb65cf1'
  },
  {
    id: '0056_compute_kubernetes_workspace',
    checksum: '658ff2adbd570b019249e119f3e5579e27c385ab247321311a383ff3739f5e7d'
  },
  {
    id: '0057_project_optimization_prompt',
    checksum: '226fb954f1b09aeab18527a4562a9a0f5551145edf5259e57513f73c8dbb150e'
  },
  {
    id: '0058_session_schedules',
    checksum: '34de49a74680988ffc8869da9bc6a589ebf75be9fe0681d979ace4ee29477858'
  },
  {
    id: '0059_session_history',
    checksum: '0b84c5dfeb4534b35726af4381ef7e8bbce1c8fa6c7772438e96fe68a514d458'
  },
  {
    id: '0060_image_models',
    checksum: '549a15be3440345a2278522be0928cf3d0652e1e0eacb5c373ac32b91421a035'
  },
  {
    id: '0061_team_literature_links',
    checksum: '6d717c282058d687d54af4c0964ab0355f539a294c6f4283cb4b915d94bff16a'
  },
  {
    id: '0062_literature_collection_search',
    checksum: '719c7d75b3ba10c7d8cb2ef5fb1ae01c746742e1e02322a949fbdd812d94733b'
  }
]
const LEGACY_PROJECT_ID = 'package-smoke-legacy-project'
const SQLITE_VERSION_PATTERN = /^\d+\.\d+\.\d+$/

const assertApplicationMigrationLedger = (
  rows,
  expectedMigrationCount = EXPECTED_MIGRATION_LEDGER.length
) => {
  if (
    !Number.isSafeInteger(expectedMigrationCount) ||
    expectedMigrationCount < 1 ||
    expectedMigrationCount > EXPECTED_MIGRATION_LEDGER.length
  ) {
    throw new Error('Expected migration count is outside the supported application ledger.')
  }
  const expectedLedger = EXPECTED_MIGRATION_LEDGER.slice(0, expectedMigrationCount)
  if (
    rows.length !== expectedLedger.length ||
    expectedLedger.some(
      (expected, index) =>
        rows[index]?.id !== expected.id || rows[index]?.checksum !== expected.checksum
    )
  ) {
    throw new Error(
      'Packaged application did not record the expected application database migration ledger.'
    )
  }
}

const readDatabaseMigrationLedger = async (configRoot) => {
  const databasePath = join(configRoot, 'open-science.db').replaceAll('\\', '/')
  const client = new PrismaClient({ datasources: { db: { url: `file:${databasePath}` } } })
  try {
    const tables = await client.$queryRawUnsafe(
      `SELECT "name" FROM "sqlite_schema" WHERE "type" = 'table' AND "name" = '_open_science_migrations'`
    )
    if (tables.length === 0) return null
    return await client.$queryRawUnsafe(
      'SELECT "id", "checksum" FROM "_open_science_migrations" ORDER BY "id"'
    )
  } finally {
    await client.$disconnect()
  }
}

const verifyDatabaseMigrationLedger = async (configRoot, expectedMigrationCount) => {
  const rows = await readDatabaseMigrationLedger(configRoot)
  if (!rows) throw new Error('Packaged application did not create the database migration ledger.')
  assertApplicationMigrationLedger(rows, expectedMigrationCount)
}

const seedLegacyDatabase = async (configRoot) => {
  await mkdir(configRoot, { recursive: true })
  const databasePath = join(configRoot, 'open-science.db').replaceAll('\\', '/')
  const client = new PrismaClient({ datasources: { db: { url: `file:${databasePath}` } } })
  try {
    await client.$executeRawUnsafe(`CREATE TABLE "Project" (
      "id" TEXT NOT NULL PRIMARY KEY,
      "name" TEXT NOT NULL,
      "description" TEXT NOT NULL DEFAULT '',
      "isExample" BOOLEAN NOT NULL DEFAULT false,
      "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      "updatedAt" DATETIME NOT NULL
    )`)
    await client.$executeRawUnsafe(
      `INSERT INTO "Project" ("id", "name", "updatedAt") VALUES ('${LEGACY_PROJECT_ID}', 'Preserved package smoke project', CURRENT_TIMESTAMP)`
    )
  } finally {
    await client.$disconnect()
  }
}

const verifyLegacyProjectPreserved = async (configRoot) => {
  const databasePath = join(configRoot, 'open-science.db').replaceAll('\\', '/')
  const client = new PrismaClient({ datasources: { db: { url: `file:${databasePath}` } } })
  try {
    const rows = await client.$queryRawUnsafe(
      `SELECT "name", "agentContext", "archivedAt" FROM "Project" WHERE "id" = '${LEGACY_PROJECT_ID}'`
    )
    if (
      rows.length !== 1 ||
      rows[0]?.name !== 'Preserved package smoke project' ||
      rows[0]?.agentContext !== ''
    ) {
      throw new Error('Packaged application did not preserve the legacy database fixture.')
    }
  } finally {
    await client.$disconnect()
  }
}

const parsePackagedSqliteVersion = (output) => {
  for (const line of output.split(/\r?\n/)) {
    let message = line.replace(/^\[main\] /, '')
    if (!line.startsWith('[main] ')) {
      try {
        const record = JSON.parse(line)
        if (record?.scope !== 'main' || typeof record.msg !== 'string') continue
        message = record.msg
      } catch {
        // Launch captures also contain raw Node and native stderr.
        continue
      }
    }
    const sqliteVersion = message.match(
      /^database runtime verified: sqlite_version=(\d+\.\d+\.\d+)\s*$/
    )?.[1]
    if (sqliteVersion) return sqliteVersion
  }
  throw new Error('Packaged application did not report its SQLite runtime version.')
}

const readDesktopSqliteVersion = async (configRoot, desktopPid) => {
  if (!Number.isSafeInteger(desktopPid) || desktopPid <= 0) {
    throw new Error('Packaged desktop process did not provide a valid PID.')
  }
  // Desktop redirects Node output to a per-launch log. Never accept a previous smoke cycle's
  // evidence: a reopen must independently verify the packaged SQLite runtime again.
  const logs = join(configRoot, 'logs')
  const pattern = new RegExp(`^desktop-backend-${desktopPid}-\\d+\\.log$`)
  const entries = (await readdir(logs, { withFileTypes: true })).filter(
    (entry) => entry.isFile() && pattern.test(entry.name)
  )
  if (entries.length !== 1) {
    throw new Error(
      `Expected one backend log for desktop PID ${desktopPid}, found ${entries.length}.`
    )
  }
  return parsePackagedSqliteVersion(await readFile(join(logs, entries[0].name), 'utf8'))
}

const writeDatabaseMigrationCertification = async ({ output, sqliteVersions, checks }) => {
  const versions = [...new Set(sqliteVersions)]
  if (
    versions.length !== 1 ||
    !SQLITE_VERSION_PATTERN.test(versions[0] ?? '') ||
    checks?.freshInstall !== 'passed' ||
    checks?.legacyAdoption !== 'passed' ||
    checks?.reopen !== 'passed' ||
    checks?.specialPath !== 'passed'
  ) {
    throw new Error('Packaged database migration certification is incomplete or inconsistent.')
  }
  const evidence = {
    schemaVersion: 1,
    compatibilityFloor: {
      migrationId: BASELINE_ID,
      migrationChecksum: BASELINE_CHECKSUM,
      sqliteVersion: versions[0]
    },
    checks
  }
  await writeFile(output, `${JSON.stringify(evidence, null, 2)}\n`, 'utf8')
  return evidence
}

export {
  assertApplicationMigrationLedger,
  parsePackagedSqliteVersion,
  readDesktopSqliteVersion,
  readDatabaseMigrationLedger,
  seedLegacyDatabase,
  verifyDatabaseMigrationLedger,
  verifyLegacyProjectPreserved,
  writeDatabaseMigrationCertification
}
