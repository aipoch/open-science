import { teamLiteratureLinksMigration } from './migrations/0061-team-literature-links'
import {
  literatureCollectionSearchMigration,
  backfillLiteratureCollectionSearch
} from './migrations/0062-literature-collection-search'
import { sessionSchedulesMigration } from './migrations/0058-session-schedules'
import {
  imageModelsMigration,
  IMAGE_MODELS_ALLOWED_SUFFIX_CHECKS
} from './migrations/0060-image-models'
import { computeKubernetesWorkspaceMigration } from './migrations/0056-compute-kubernetes-workspace'
import { sessionDiscussionParentMigration } from './migrations/0055-session-discussion-parent'
import { projectOptimizationPromptMigration } from './migrations/0057-project-optimization-prompt'
import { pascalcaseTableNamesMigration } from './migrations/0049-pascalcase-table-names'
import { pdfAnnotationSharingMigration } from './migrations/0048-pdf-annotation-sharing'
import { journalAttributesMigration } from './migrations/0046-journal-attributes'
import { sessionReplayMigration } from './migrations/0047-session-replay'
import { literatureSmartCollectionsMigration } from './migrations/0044-literature-smart-collections'
import { literatureSmartPauseRunMigration } from './migrations/0045-literature-smart-pause-run'
import { literatureTranslationMigration } from './migrations/0050-literature-translation'
import {
  jsonlSessionHistory0055Migration,
  jsonlSessionHistory0058Migration,
  legacySessionHistoryMigration,
  sessionHistoryMigration
} from './migrations/0059-session-history'
import { literatureReadingStatusMigration } from './migrations/0051-literature-reading-status'
import {
  literaturePersonalNoteSearchMigration,
  backfillLiteraturePersonalNoteSearch
} from './migrations/0052-literature-personal-note-search'
import {
  slurmJobReliabilityMigration,
  SLURM_JOB_RELIABILITY_ALLOWED_SUFFIX_CHECKS,
  SLURM_JOB_RELIABILITY_ADDED_COLUMNS
} from './migrations/0054-slurm-job-reliability'
import { classificationUsageMigration } from './migrations/0042-classification-usage'
import {
  literatureDoiIdentityMigration,
  backfillLiteratureDoiIdentity
} from './migrations/0053-literature-doi-identity'
import { literatureCollectionRevisionMigration } from './migrations/0040-literature-collection-revision'
import { bookmarksMigration } from './migrations/0041-bookmarks'
import { pdfAnnotationsMigration } from './migrations/0043-pdf-annotations'
import {
  literatureSearchTextMigration,
  backfillLiteratureSearchText
} from './migrations/0038-literature-search-text'
import { literatureMetadataCommitReceiptMigration } from './migrations/0039-literature-metadata-commit-receipt'
import { literaturePdfProvenanceMigration } from './migrations/0035-literature-pdf-provenance'
import {
  literatureInboxIntegrityMigration,
  literatureDiscoveryBackfillStatement
} from './migrations/0037-literature-inbox-integrity'
import { permissionApprovalSummaryMigration } from './migrations/0032-permission-approval-summary'
import { computeJobHarvestRetryMigration } from './migrations/0033-compute-job-harvest-retry'
import { projectArchiveRevisionMigration } from './migrations/0031-project-archive-revision'
import { createHash } from 'node:crypto'
import { access, readdir, rename, rm } from 'node:fs/promises'
import { basename, dirname } from 'node:path'

import type { PrismaClient } from '@prisma/client'
import type { DatabaseStartupErrorCode } from '../../shared/database-startup'

import {
  CURRENT_RUNTIME_SCHEMA_TABLES,
  RUNTIME_SCHEMA_BASELINE_CONTRACT,
  adaptMigrationOperationsForCurrentSchema,
  applyRuntimeSchemaBaseline,
  hasCurrentManagedFileVersionFoundation,
  normalizeSchemaObjectSql,
  prepareRuntimeSchemaBaseline,
  verifyCurrentRuntimeSchema,
  verifyCurrentRuntimeSchemaTables,
  verifyRuntimeSchemaBaseline,
  type AllowedSuffixCheckConstraints
} from './legacy-baseline-adapter'
import { DatabaseValidationError } from './database-validation-error'
import { migrationSqlExecutor } from './migration-sql-executor'
import { runtimeSchemaBaselineMigration } from './migrations/0001-runtime-schema-baseline'
import { projectAgentContextMigration } from './migrations/0002-project-agent-context'
import { grantedLocalRootsMigration } from './migrations/0003-granted-local-roots'
import { reviewAssessmentSnapshotsMigration } from './migrations/0004-review-assessment-snapshots'
import { projectPreviewStateOwnerFkMigration } from './migrations/0005-project-preview-state-owner-fk'
import { databaseDomainConstraintsMigration } from './migrations/0006-database-domain-constraints'
import { notificationAttentionMetadataMigration } from './migrations/0007-notification-attention-metadata'
import { databaseJsonConstraintsMigration } from './migrations/0008-database-json-constraints'
import { visionEvidenceMigration } from './migrations/0009-vision-evidence'
import { computePasswordAuthMigration } from './migrations/0010-compute-password-auth'
import { crossResourceTagsMigration } from './migrations/0011-cross-resource-tags'
import { tagOrderingMigration } from './migrations/0012-tag-ordering'
import { sessionProjectionMigration } from './migrations/0013-session-projection'
import { reviewQueryIndexesMigration } from './migrations/0014-review-query-indexes'
import { sessionModelCallUsageMigration } from './migrations/0015-session-model-call-usage'
import { computeJobSensitiveDataEncryptionMigration } from './migrations/0016-compute-job-sensitive-data-encryption'
import {
  agentMemoryProjectScopeMigration,
  MEMORY_AUXILIARY_SCHEMA_OBJECTS,
  MEMORY_AUXILIARY_TABLE_NAMES
} from './migrations/0017-agent-memory-project-scope'
import { sessionAuxiliaryTurnUsageMigration } from './migrations/0018-session-auxiliary-turn-usage'
import { sessionUsageAttributionMigration } from './migrations/0019-session-usage-attribution'
import { computeJobAnalysisStateMigration } from './migrations/0020-compute-job-analysis-state'
import { computeJobAnalysisConstraintsMigration } from './migrations/0021-compute-job-analysis-constraints'
import { memoryGlobalContentUniqueMigration } from './migrations/0022-memory-global-content-unique'
import { computeJobOperationMigration } from './migrations/0023-compute-job-operation'
import { computeJobFileEvidenceMigration } from './migrations/0024-compute-job-file-evidence'
import {
  artifactLiteratureManifestReferenceRepairStatements,
  literatureContentBlobBackfillStatements,
  literatureFoundationMigration
} from './migrations/0030-literature-foundation'
import {
  managedFileVersionFoundationCurrentSchemaAdoptionStatements,
  managedFileVersionFoundationMigration
} from './migrations/0025-managed-file-version-foundation'
import { computeJobRemoteCleanupMigration } from './migrations/0026-compute-job-remote-cleanup'
import { projectSessionDefaultsMigration } from './migrations/0027-project-session-defaults'
import { numericAndNullConstraintsMigration } from './migrations/0028-database-numeric-and-null-constraints'
import { computeHostExecutionModeMigration } from './migrations/0029-compute-host-execution-mode'
import { contentVerificationObservationMigration } from './migrations/0036-content-verification-observation'
import { backgroundResultDeliveryMigration } from './migrations/0034-background-result-delivery'
import {
  applySqliteMigrationOperations,
  type SqliteMigrationOperation
} from './sqlite-schema-migrations'

// Schema work can exceed Prisma's 5-second default under disk/scanner contention.
// Keep the existing heavy-migration budget for every atomic migration, including baseline adoption.
const MIGRATION_TRANSACTION_TIMEOUT_MS = 120_000

type MigrationVerifierDescriptor =
  | {
      kind: 'runtime-schema-baseline'
      version: 1
      contract: readonly string[]
    }
  | {
      kind: 'table-exists'
      version: 1
      table: string
    }
  | {
      kind: 'column-exists'
      version: 1
      table: string
      column: string
    }
  | {
      kind: 'foreign-key-exists'
      version: 2
      table: string
      column: string
      referencedTable: string
      referencedColumn: string
      onDelete: string
      onUpdate: string
    }
  | {
      kind: 'check-constraints-exist'
      version: 1
      tables: readonly {
        table: string
        constraints: readonly { name: string; expression: string }[]
      }[]
    }
  | {
      kind: 'indexes-exist'
      version: 1
      indexes: readonly { name: string; sql: string }[]
    }
  | { kind: 'indexes-absent'; version: 1; names: readonly string[] }
  | { kind: 'foreign-key-integrity'; version: 1 }
  | { kind: 'managed-file-version-domain'; version: 1 }
  | {
      kind: 'sqlite-schema-objects-exist'
      version: 1
      objects: readonly { type: 'table' | 'trigger' | 'view'; name: string; sql: string }[]
    }
  | {
      kind: 'table-value-equals'
      version: 1
      table: string
      keyColumn: string
      keyValue: string
      valueColumn: string
      expectedValue: string | number
    }

type MigrationVerifiers = readonly [MigrationVerifierDescriptor, ...MigrationVerifierDescriptor[]]

const normalizeChecksumText = (value: string): string =>
  value.replaceAll('\r\n', '\n').replaceAll('\r', '\n')

const lengthPrefixedChecksumText = (value: string): string => {
  const normalized = normalizeChecksumText(value)
  return `${Buffer.byteLength(normalized, 'utf8')}:${normalized}`
}

const serializeMigrationVerifier = (verifier: MigrationVerifierDescriptor): string => {
  switch (verifier.kind) {
    case 'indexes-absent':
      return `indexes-absent:v${verifier.version}:${verifier.names.map(lengthPrefixedChecksumText).join('')}`
    case 'runtime-schema-baseline':
      return `runtime-schema-baseline:v${verifier.version}:${verifier.contract
        .map(lengthPrefixedChecksumText)
        .join('')}`
    case 'table-exists':
      return `table-exists:v${verifier.version}:${lengthPrefixedChecksumText(verifier.table)}`
    case 'column-exists':
      return `column-exists:v${verifier.version}:${lengthPrefixedChecksumText(verifier.table)}${lengthPrefixedChecksumText(verifier.column)}`
    case 'foreign-key-exists':
      return `foreign-key-exists:v${verifier.version}:${[
        verifier.table,
        verifier.column,
        verifier.referencedTable,
        verifier.referencedColumn,
        verifier.onDelete,
        verifier.onUpdate
      ]
        .map(lengthPrefixedChecksumText)
        .join('')}`
    case 'check-constraints-exist':
      return `check-constraints-exist:v${verifier.version}:${verifier.tables
        .flatMap(({ table, constraints }) => [
          table,
          ...constraints.flatMap(({ name, expression }) => [name, expression])
        ])
        .map(lengthPrefixedChecksumText)
        .join('')}`
    case 'indexes-exist':
      return `indexes-exist:v${verifier.version}:${verifier.indexes
        .flatMap(({ name, sql }) => [name, sql])
        .map(lengthPrefixedChecksumText)
        .join('')}`
    case 'foreign-key-integrity':
      return `foreign-key-integrity:v${verifier.version}`
    case 'managed-file-version-domain':
      return `managed-file-version-domain:v${verifier.version}`
    case 'sqlite-schema-objects-exist':
      return `sqlite-schema-objects-exist:v${verifier.version}:${verifier.objects
        .flatMap(({ type, name, sql }) => [type, name, sql])
        .map(lengthPrefixedChecksumText)
        .join('')}`
    case 'table-value-equals':
      return `table-value-equals:v${verifier.version}:${[
        verifier.table,
        verifier.keyColumn,
        verifier.keyValue,
        verifier.valueColumn,
        String(verifier.expectedValue)
      ]
        .map(lengthPrefixedChecksumText)
        .join('')}`
  }
}

const BASELINE_ID = runtimeSchemaBaselineMigration.id

const checksumMigrationPayload = (
  id: string,
  statements: readonly string[],
  verifiers: MigrationVerifiers,
  operations: readonly SqliteMigrationOperation[] = []
): string => {
  const hash = createHash('sha256')
  for (const [kind, values] of [
    ['id', [id]],
    ['statement', statements],
    ['verifier', verifiers.map(serializeMigrationVerifier)]
  ] as const) {
    for (const value of values) {
      const normalized = normalizeChecksumText(value)
      hash.update(`${kind}:${Buffer.byteLength(normalized, 'utf8')}:`, 'utf8')
      hash.update(normalized, 'utf8')
    }
  }
  for (const operation of operations) {
    const serialized = JSON.stringify(operation, (_key, value: unknown) =>
      typeof value === 'string' ? normalizeChecksumText(value) : value
    )
    hash.update(`operation:${Buffer.byteLength(serialized, 'utf8')}:`, 'utf8')
    hash.update(serialized, 'utf8')
  }
  return hash.digest('hex')
}

const LITERATURE_DOI_IDENTITY_CHECKSUM = checksumMigrationPayload(
  literatureDoiIdentityMigration.id,
  literatureDoiIdentityMigration.statements,
  literatureDoiIdentityMigration.verifiers
)
const LITERATURE_SEARCH_TEXT_CHECKSUM = checksumMigrationPayload(
  literatureSearchTextMigration.id,
  literatureSearchTextMigration.statements,
  literatureSearchTextMigration.verifiers
)
const LITERATURE_PERSONAL_NOTE_SEARCH_CHECKSUM = checksumMigrationPayload(
  literaturePersonalNoteSearchMigration.id,
  literaturePersonalNoteSearchMigration.statements,
  literaturePersonalNoteSearchMigration.verifiers,
  literaturePersonalNoteSearchMigration.operations
)
const LITERATURE_COLLECTION_SEARCH_CHECKSUM = checksumMigrationPayload(
  literatureCollectionSearchMigration.id,
  literatureCollectionSearchMigration.statements,
  literatureCollectionSearchMigration.verifiers
)
const BASELINE_CHECKSUM = checksumMigrationPayload(
  BASELINE_ID,
  runtimeSchemaBaselineMigration.statements,
  runtimeSchemaBaselineMigration.verifiers
)
const PROJECT_AGENT_CONTEXT_CHECKSUM = checksumMigrationPayload(
  projectAgentContextMigration.id,
  projectAgentContextMigration.statements,
  projectAgentContextMigration.verifiers
)
const GRANTED_LOCAL_ROOTS_CHECKSUM = checksumMigrationPayload(
  grantedLocalRootsMigration.id,
  grantedLocalRootsMigration.statements,
  grantedLocalRootsMigration.verifiers
)
const REVIEW_ASSESSMENT_SNAPSHOTS_CHECKSUM = checksumMigrationPayload(
  reviewAssessmentSnapshotsMigration.id,
  reviewAssessmentSnapshotsMigration.statements,
  reviewAssessmentSnapshotsMigration.verifiers
)
const PROJECT_PREVIEW_STATE_OWNER_FK_CHECKSUM = checksumMigrationPayload(
  projectPreviewStateOwnerFkMigration.id,
  projectPreviewStateOwnerFkMigration.statements,
  projectPreviewStateOwnerFkMigration.verifiers
)
const DATABASE_DOMAIN_CONSTRAINTS_CHECKSUM = checksumMigrationPayload(
  databaseDomainConstraintsMigration.id,
  databaseDomainConstraintsMigration.statements,
  databaseDomainConstraintsMigration.verifiers,
  databaseDomainConstraintsMigration.operations
)
const NOTIFICATION_ATTENTION_METADATA_CHECKSUM = checksumMigrationPayload(
  notificationAttentionMetadataMigration.id,
  notificationAttentionMetadataMigration.statements,
  notificationAttentionMetadataMigration.verifiers,
  notificationAttentionMetadataMigration.operations
)
const DATABASE_JSON_CONSTRAINTS_CHECKSUM = checksumMigrationPayload(
  databaseJsonConstraintsMigration.id,
  databaseJsonConstraintsMigration.statements,
  databaseJsonConstraintsMigration.verifiers,
  databaseJsonConstraintsMigration.operations
)
const MANAGED_FILE_VERSION_FOUNDATION_CHECKSUM = checksumMigrationPayload(
  managedFileVersionFoundationMigration.id,
  managedFileVersionFoundationMigration.statements,
  managedFileVersionFoundationMigration.verifiers
)
const BACKGROUND_RESULT_DELIVERY_CHECKSUM = checksumMigrationPayload(
  backgroundResultDeliveryMigration.id,
  backgroundResultDeliveryMigration.statements,
  backgroundResultDeliveryMigration.verifiers,
  backgroundResultDeliveryMigration.operations
)
const VISION_EVIDENCE_CHECKSUM = checksumMigrationPayload(
  visionEvidenceMigration.id,
  visionEvidenceMigration.statements,
  visionEvidenceMigration.verifiers,
  visionEvidenceMigration.operations
)
const COMPUTE_PASSWORD_AUTH_CHECKSUM = checksumMigrationPayload(
  computePasswordAuthMigration.id,
  computePasswordAuthMigration.statements,
  computePasswordAuthMigration.verifiers,
  computePasswordAuthMigration.operations
)
const CROSS_RESOURCE_TAGS_CHECKSUM = checksumMigrationPayload(
  crossResourceTagsMigration.id,
  crossResourceTagsMigration.statements,
  crossResourceTagsMigration.verifiers,
  crossResourceTagsMigration.operations
)
const TAG_ORDERING_CHECKSUM = checksumMigrationPayload(
  tagOrderingMigration.id,
  tagOrderingMigration.statements,
  tagOrderingMigration.verifiers,
  tagOrderingMigration.operations
)
const SESSION_PROJECTION_CHECKSUM = checksumMigrationPayload(
  sessionProjectionMigration.id,
  sessionProjectionMigration.statements,
  sessionProjectionMigration.verifiers,
  sessionProjectionMigration.operations
)
const REVIEW_QUERY_INDEXES_CHECKSUM = checksumMigrationPayload(
  reviewQueryIndexesMigration.id,
  reviewQueryIndexesMigration.statements,
  reviewQueryIndexesMigration.verifiers,
  reviewQueryIndexesMigration.operations
)
const SESSION_MODEL_CALL_USAGE_CHECKSUM = checksumMigrationPayload(
  sessionModelCallUsageMigration.id,
  sessionModelCallUsageMigration.statements,
  sessionModelCallUsageMigration.verifiers,
  sessionModelCallUsageMigration.operations
)
const AGENT_MEMORY_PROJECT_SCOPE_CHECKSUM = checksumMigrationPayload(
  agentMemoryProjectScopeMigration.id,
  agentMemoryProjectScopeMigration.statements,
  agentMemoryProjectScopeMigration.verifiers,
  agentMemoryProjectScopeMigration.operations
)
const SESSION_AUXILIARY_TURN_USAGE_CHECKSUM = checksumMigrationPayload(
  sessionAuxiliaryTurnUsageMigration.id,
  sessionAuxiliaryTurnUsageMigration.statements,
  sessionAuxiliaryTurnUsageMigration.verifiers,
  sessionAuxiliaryTurnUsageMigration.operations
)
const SESSION_USAGE_ATTRIBUTION_CHECKSUM = checksumMigrationPayload(
  sessionUsageAttributionMigration.id,
  sessionUsageAttributionMigration.statements,
  sessionUsageAttributionMigration.verifiers,
  sessionUsageAttributionMigration.operations
)
const COMPUTE_JOB_ANALYSIS_STATE_CHECKSUM = checksumMigrationPayload(
  computeJobAnalysisStateMigration.id,
  computeJobAnalysisStateMigration.statements,
  computeJobAnalysisStateMigration.verifiers,
  computeJobAnalysisStateMigration.operations
)
const COMPUTE_JOB_ANALYSIS_CONSTRAINTS_CHECKSUM = checksumMigrationPayload(
  computeJobAnalysisConstraintsMigration.id,
  computeJobAnalysisConstraintsMigration.statements,
  computeJobAnalysisConstraintsMigration.verifiers,
  computeJobAnalysisConstraintsMigration.operations
)
const MEMORY_GLOBAL_CONTENT_UNIQUE_CHECKSUM = checksumMigrationPayload(
  memoryGlobalContentUniqueMigration.id,
  memoryGlobalContentUniqueMigration.statements,
  memoryGlobalContentUniqueMigration.verifiers,
  memoryGlobalContentUniqueMigration.operations
)
const COMPUTE_JOB_FILE_EVIDENCE_CHECKSUM = checksumMigrationPayload(
  computeJobFileEvidenceMigration.id,
  computeJobFileEvidenceMigration.statements,
  computeJobFileEvidenceMigration.verifiers,
  computeJobFileEvidenceMigration.operations
)
const COMPUTE_JOB_REMOTE_CLEANUP_CHECKSUM = checksumMigrationPayload(
  computeJobRemoteCleanupMigration.id,
  computeJobRemoteCleanupMigration.statements,
  computeJobRemoteCleanupMigration.verifiers,
  computeJobRemoteCleanupMigration.operations
)
const PROJECT_SESSION_DEFAULTS_CHECKSUM = checksumMigrationPayload(
  projectSessionDefaultsMigration.id,
  projectSessionDefaultsMigration.statements,
  projectSessionDefaultsMigration.verifiers,
  projectSessionDefaultsMigration.operations
)
const NUMERIC_AND_NULL_CONSTRAINTS_CHECKSUM = checksumMigrationPayload(
  numericAndNullConstraintsMigration.id,
  numericAndNullConstraintsMigration.statements,
  numericAndNullConstraintsMigration.verifiers,
  numericAndNullConstraintsMigration.operations
)
const COMPUTE_HOST_EXECUTION_MODE_CHECKSUM = checksumMigrationPayload(
  computeHostExecutionModeMigration.id,
  computeHostExecutionModeMigration.statements,
  computeHostExecutionModeMigration.verifiers,
  computeHostExecutionModeMigration.operations
)
const LITERATURE_FOUNDATION_CHECKSUM = checksumMigrationPayload(
  literatureFoundationMigration.id,
  literatureFoundationMigration.statements,
  literatureFoundationMigration.verifiers,
  literatureFoundationMigration.operations
)
const COMPUTE_JOB_SENSITIVE_DATA_ENCRYPTION_CHECKSUM = checksumMigrationPayload(
  computeJobSensitiveDataEncryptionMigration.id,
  computeJobSensitiveDataEncryptionMigration.statements,
  computeJobSensitiveDataEncryptionMigration.verifiers,
  computeJobSensitiveDataEncryptionMigration.operations
)
const COMPUTE_JOB_OPERATION_CHECKSUM = checksumMigrationPayload(
  computeJobOperationMigration.id,
  computeJobOperationMigration.statements,
  computeJobOperationMigration.verifiers,
  computeJobOperationMigration.operations
)
const LITERATURE_SMART_PAUSE_RUN_CHECKSUM = checksumMigrationPayload(
  literatureSmartPauseRunMigration.id,
  literatureSmartPauseRunMigration.statements,
  literatureSmartPauseRunMigration.verifiers,
  literatureSmartPauseRunMigration.operations
)
const DATABASE_DOMAIN_ALLOWED_SUFFIX_CHECKS: AllowedSuffixCheckConstraints = Object.fromEntries(
  databaseDomainConstraintsMigration.verifiers[0].tables.map(({ table, constraints }) => [
    table,
    Object.fromEntries(constraints.map(({ name, expression }) => [name, expression]))
  ])
)
const NOTIFICATION_ATTENTION_ALLOWED_SUFFIX_CHECKS: AllowedSuffixCheckConstraints =
  Object.fromEntries(
    notificationAttentionMetadataMigration.verifiers
      .filter((verifier) => verifier.kind === 'check-constraints-exist')
      .flatMap((verifier) => verifier.tables)
      .map(({ table, constraints }) => [
        table,
        Object.fromEntries(constraints.map(({ name, expression }) => [name, expression]))
      ])
  )
const DATABASE_JSON_ALLOWED_SUFFIX_CHECKS: AllowedSuffixCheckConstraints = Object.fromEntries(
  databaseJsonConstraintsMigration.verifiers
    .filter((verifier) => verifier.kind === 'check-constraints-exist')
    .flatMap((verifier) => verifier.tables)
    .map(({ table, constraints }) => [
      table,
      Object.fromEntries(constraints.map(({ name, expression }) => [name, expression]))
    ])
)
const VISION_EVIDENCE_ALLOWED_SUFFIX_CHECKS: AllowedSuffixCheckConstraints = Object.fromEntries(
  visionEvidenceMigration.verifiers
    .filter((verifier) => verifier.kind === 'check-constraints-exist')
    .flatMap((verifier) => verifier.tables)
    .map(({ table, constraints }) => [
      table,
      Object.fromEntries(constraints.map(({ name, expression }) => [name, expression]))
    ])
)
const COMPUTE_PASSWORD_AUTH_ALLOWED_SUFFIX_CHECKS: AllowedSuffixCheckConstraints =
  Object.fromEntries(
    computePasswordAuthMigration.verifiers
      .filter((verifier) => verifier.kind === 'check-constraints-exist')
      .flatMap((verifier) => verifier.tables)
      .map(({ table, constraints }) => [
        table,
        Object.fromEntries(constraints.map(({ name, expression }) => [name, expression]))
      ])
  )
const CROSS_RESOURCE_TAGS_ALLOWED_SUFFIX_CHECKS: AllowedSuffixCheckConstraints = Object.fromEntries(
  crossResourceTagsMigration.verifiers
    .filter((verifier) => verifier.kind === 'check-constraints-exist')
    .flatMap((verifier) => verifier.tables)
    .map(({ table, constraints }) => [
      table,
      Object.fromEntries(constraints.map(({ name, expression }) => [name, expression]))
    ])
)
const AGENT_MEMORY_PROJECT_SCOPE_ALLOWED_SUFFIX_CHECKS: AllowedSuffixCheckConstraints =
  Object.fromEntries(
    agentMemoryProjectScopeMigration.verifiers
      .filter((verifier) => verifier.kind === 'check-constraints-exist')
      .flatMap((verifier) => verifier.tables)
      .map(({ table, constraints }) => [
        table,
        Object.fromEntries(constraints.map(({ name, expression }) => [name, expression]))
      ])
  )
const SESSION_AUXILIARY_TURN_USAGE_ALLOWED_SUFFIX_CHECKS: AllowedSuffixCheckConstraints =
  Object.fromEntries(
    sessionAuxiliaryTurnUsageMigration.verifiers
      .filter((verifier) => verifier.kind === 'check-constraints-exist')
      .flatMap((verifier) => verifier.tables)
      .map(({ table, constraints }) => [
        table,
        Object.fromEntries(constraints.map(({ name, expression }) => [name, expression]))
      ])
  )
const COMPUTE_JOB_OPERATION_ALLOWED_SUFFIX_CHECKS: AllowedSuffixCheckConstraints =
  Object.fromEntries(
    computeJobOperationMigration.verifiers
      .filter((verifier) => verifier.kind === 'check-constraints-exist')
      .flatMap((verifier) => verifier.tables)
      .map(({ table, constraints }) => [
        table,
        Object.fromEntries(constraints.map(({ name, expression }) => [name, expression]))
      ])
  )
const NUMERIC_AND_NULL_ALLOWED_SUFFIX_CHECKS: AllowedSuffixCheckConstraints = Object.fromEntries(
  numericAndNullConstraintsMigration.verifiers[0].tables.map(({ table, constraints }) => [
    table,
    Object.fromEntries(constraints.map(({ name, expression }) => [name, expression]))
  ])
)
const CLASSIFICATION_ALLOWED_SUFFIX_CHECKS: AllowedSuffixCheckConstraints = {
  SessionAuxiliaryTurnUsage: {
    // Keep both suffixes accepted while replaying a ledger that predates image usage.
    SessionAuxiliaryTurnUsage_source_check: [
      `"source" IN ('reviewer', 'side-chat', 'vision', 'session-details', 'host-llm', 'artifact-code-reconstruction', 'context-compaction', 'classification')`,
      `"source" IN ('reviewer', 'side-chat', 'vision', 'session-details', 'host-llm', 'artifact-code-reconstruction', 'context-compaction', 'classification', 'image-generation')`
    ]
  }
}
const mergeAllowedSuffixChecks = (
  ...contracts: readonly AllowedSuffixCheckConstraints[]
): AllowedSuffixCheckConstraints => {
  const merged: Record<string, Record<string, string | readonly string[]>> = {}
  for (const contract of contracts) {
    for (const [table, constraints] of Object.entries(contract)) {
      merged[table] ??= {}
      for (const [name, value] of Object.entries(constraints)) {
        const prior = merged[table][name]
        const values = [
          ...(prior === undefined ? [] : Array.isArray(prior) ? prior : [prior]),
          ...(Array.isArray(value) ? value : [value])
        ]
        merged[table][name] = [...new Set(values)]
      }
    }
  }
  return merged
}
const MIGRATION_MANIFEST = [
  {
    ...runtimeSchemaBaselineMigration,
    checksum: BASELINE_CHECKSUM,
    backupOnApply: 'required',
    backupRetention: 'retain'
  },
  {
    ...projectAgentContextMigration,
    checksum: PROJECT_AGENT_CONTEXT_CHECKSUM,
    backupOnApply: 'required',
    backupRetention: 'retain'
  },
  {
    ...grantedLocalRootsMigration,
    checksum: GRANTED_LOCAL_ROOTS_CHECKSUM,
    backupOnApply: 'required',
    backupRetention: 'retain'
  },
  {
    ...reviewAssessmentSnapshotsMigration,
    checksum: REVIEW_ASSESSMENT_SNAPSHOTS_CHECKSUM,
    backupOnApply: 'required',
    backupRetention: 'retain'
  },
  {
    ...projectPreviewStateOwnerFkMigration,
    checksum: PROJECT_PREVIEW_STATE_OWNER_FK_CHECKSUM,
    backupOnApply: 'required',
    backupRetention: 'retain'
  },
  {
    ...databaseDomainConstraintsMigration,
    checksum: DATABASE_DOMAIN_CONSTRAINTS_CHECKSUM,
    backupOnApply: 'required',
    backupRetention: 'retain'
  },
  {
    ...notificationAttentionMetadataMigration,
    checksum: NOTIFICATION_ATTENTION_METADATA_CHECKSUM,
    backupOnApply: 'required',
    backupRetention: 'retain'
  },
  {
    ...databaseJsonConstraintsMigration,
    checksum: DATABASE_JSON_CONSTRAINTS_CHECKSUM,
    backupOnApply: 'required',
    backupRetention: 'retain'
  },
  {
    ...visionEvidenceMigration,
    checksum: VISION_EVIDENCE_CHECKSUM,
    backupOnApply: 'required',
    backupRetention: 'retain'
  },
  {
    ...computePasswordAuthMigration,
    checksum: COMPUTE_PASSWORD_AUTH_CHECKSUM,
    backupOnApply: 'required',
    backupRetention: 'retain'
  },
  {
    ...crossResourceTagsMigration,
    checksum: CROSS_RESOURCE_TAGS_CHECKSUM,
    backupOnApply: 'required',
    backupRetention: 'retain'
  },
  {
    ...tagOrderingMigration,
    checksum: TAG_ORDERING_CHECKSUM,
    backupOnApply: 'required',
    backupRetention: 'retain'
  },
  {
    ...sessionProjectionMigration,
    checksum: SESSION_PROJECTION_CHECKSUM,
    backupOnApply: 'required',
    backupRetention: 'retain'
  },
  {
    ...reviewQueryIndexesMigration,
    checksum: REVIEW_QUERY_INDEXES_CHECKSUM,
    backupOnApply: 'required',
    backupRetention: 'retain'
  },
  {
    ...sessionModelCallUsageMigration,
    checksum: SESSION_MODEL_CALL_USAGE_CHECKSUM,
    backupOnApply: 'required',
    backupRetention: 'retain'
  },
  {
    ...computeJobSensitiveDataEncryptionMigration,
    checksum: COMPUTE_JOB_SENSITIVE_DATA_ENCRYPTION_CHECKSUM,
    backupOnApply: 'required',
    backupRetention: 'retain'
  },
  {
    ...agentMemoryProjectScopeMigration,
    checksum: AGENT_MEMORY_PROJECT_SCOPE_CHECKSUM,
    backupOnApply: 'required',
    backupRetention: 'retain'
  },
  {
    ...sessionAuxiliaryTurnUsageMigration,
    checksum: SESSION_AUXILIARY_TURN_USAGE_CHECKSUM,
    backupOnApply: 'required',
    backupRetention: 'retain'
  },
  {
    ...sessionUsageAttributionMigration,
    checksum: SESSION_USAGE_ATTRIBUTION_CHECKSUM,
    backupOnApply: 'required',
    backupRetention: 'retain'
  },
  {
    ...computeJobAnalysisStateMigration,
    checksum: COMPUTE_JOB_ANALYSIS_STATE_CHECKSUM,
    backupOnApply: 'required',
    backupRetention: 'retain'
  },
  {
    ...computeJobAnalysisConstraintsMigration,
    checksum: COMPUTE_JOB_ANALYSIS_CONSTRAINTS_CHECKSUM,
    backupOnApply: 'required',
    backupRetention: 'retain'
  },
  {
    ...memoryGlobalContentUniqueMigration,
    checksum: MEMORY_GLOBAL_CONTENT_UNIQUE_CHECKSUM,
    backupOnApply: 'required',
    backupRetention: 'retain'
  },
  {
    ...computeJobOperationMigration,
    checksum: COMPUTE_JOB_OPERATION_CHECKSUM,
    backupOnApply: 'required',
    backupRetention: 'retain'
  },
  {
    ...computeJobFileEvidenceMigration,
    checksum: COMPUTE_JOB_FILE_EVIDENCE_CHECKSUM,
    backupOnApply: 'required',
    backupRetention: 'retain'
  },
  {
    ...managedFileVersionFoundationMigration,
    checksum: MANAGED_FILE_VERSION_FOUNDATION_CHECKSUM,
    backupOnApply: 'required',
    backupRetention: 'retain',
    foreignKeysDuringApply: 'disabled'
  },
  {
    ...computeJobRemoteCleanupMigration,
    checksum: COMPUTE_JOB_REMOTE_CLEANUP_CHECKSUM,
    backupOnApply: 'required',
    backupRetention: 'retain'
  },
  {
    ...projectSessionDefaultsMigration,
    checksum: PROJECT_SESSION_DEFAULTS_CHECKSUM,
    backupOnApply: 'required',
    backupRetention: 'retain'
  },
  {
    ...numericAndNullConstraintsMigration,
    checksum: NUMERIC_AND_NULL_CONSTRAINTS_CHECKSUM,
    backupOnApply: 'required',
    backupRetention: 'retain',
    foreignKeysDuringApply: 'disabled'
  },
  {
    ...computeHostExecutionModeMigration,
    checksum: COMPUTE_HOST_EXECUTION_MODE_CHECKSUM,
    backupOnApply: 'required',
    backupRetention: 'retain'
  },
  {
    ...literatureFoundationMigration,
    checksum: LITERATURE_FOUNDATION_CHECKSUM,
    backupOnApply: 'required',
    backupRetention: 'retain'
  },
  {
    ...projectArchiveRevisionMigration,
    checksum: checksumMigrationPayload(
      projectArchiveRevisionMigration.id,
      projectArchiveRevisionMigration.statements,
      projectArchiveRevisionMigration.verifiers,
      projectArchiveRevisionMigration.operations
    ),
    backupOnApply: 'required',
    backupRetention: 'retain'
  },
  {
    ...permissionApprovalSummaryMigration,
    checksum: checksumMigrationPayload(
      permissionApprovalSummaryMigration.id,
      permissionApprovalSummaryMigration.statements,
      permissionApprovalSummaryMigration.verifiers,
      permissionApprovalSummaryMigration.operations
    ),
    backupOnApply: 'required',
    backupRetention: 'retain'
  },
  {
    ...computeJobHarvestRetryMigration,
    checksum: checksumMigrationPayload(
      computeJobHarvestRetryMigration.id,
      computeJobHarvestRetryMigration.statements,
      computeJobHarvestRetryMigration.verifiers,
      computeJobHarvestRetryMigration.operations
    ),
    backupOnApply: 'required',
    backupRetention: 'retain',
    foreignKeysDuringApply: 'disabled'
  },
  {
    ...backgroundResultDeliveryMigration,
    checksum: BACKGROUND_RESULT_DELIVERY_CHECKSUM,
    backupOnApply: 'required',
    backupRetention: 'retain'
  },
  {
    ...literaturePdfProvenanceMigration,
    checksum: checksumMigrationPayload(
      literaturePdfProvenanceMigration.id,
      literaturePdfProvenanceMigration.statements,
      literaturePdfProvenanceMigration.verifiers,
      literaturePdfProvenanceMigration.operations
    ),
    backupOnApply: 'required',
    backupRetention: 'retain'
  },
  {
    ...contentVerificationObservationMigration,
    checksum: checksumMigrationPayload(
      contentVerificationObservationMigration.id,
      contentVerificationObservationMigration.statements,
      contentVerificationObservationMigration.verifiers,
      contentVerificationObservationMigration.operations
    ),
    backupOnApply: 'required',
    backupRetention: 'retain'
  },
  {
    ...literatureInboxIntegrityMigration,
    checksum: checksumMigrationPayload(
      literatureInboxIntegrityMigration.id,
      literatureInboxIntegrityMigration.statements,
      literatureInboxIntegrityMigration.verifiers,
      literatureInboxIntegrityMigration.operations
    ),
    backupOnApply: 'required',
    backupRetention: 'retain'
  },
  {
    ...literatureSearchTextMigration,
    checksum: LITERATURE_SEARCH_TEXT_CHECKSUM,
    backupOnApply: 'required',
    backupRetention: 'retain'
  },
  {
    ...literatureMetadataCommitReceiptMigration,
    checksum: checksumMigrationPayload(
      literatureMetadataCommitReceiptMigration.id,
      literatureMetadataCommitReceiptMigration.statements,
      literatureMetadataCommitReceiptMigration.verifiers,
      literatureMetadataCommitReceiptMigration.operations
    ),
    backupOnApply: 'required',
    backupRetention: 'retain'
  },
  {
    ...literatureCollectionRevisionMigration,
    checksum: checksumMigrationPayload(
      literatureCollectionRevisionMigration.id,
      literatureCollectionRevisionMigration.statements,
      literatureCollectionRevisionMigration.verifiers,
      literatureCollectionRevisionMigration.operations
    ),
    backupOnApply: 'required',
    backupRetention: 'retain'
  },
  {
    ...bookmarksMigration,
    checksum: checksumMigrationPayload(
      bookmarksMigration.id,
      bookmarksMigration.statements,
      bookmarksMigration.verifiers,
      bookmarksMigration.operations
    ),
    backupOnApply: 'required',
    backupRetention: 'retain'
  },
  {
    ...classificationUsageMigration,
    checksum: checksumMigrationPayload(
      classificationUsageMigration.id,
      classificationUsageMigration.statements,
      classificationUsageMigration.verifiers,
      classificationUsageMigration.operations
    ),
    backupOnApply: 'required',
    backupRetention: 'retain'
  },
  {
    ...pdfAnnotationsMigration,
    checksum: checksumMigrationPayload(
      pdfAnnotationsMigration.id,
      pdfAnnotationsMigration.statements,
      pdfAnnotationsMigration.verifiers,
      pdfAnnotationsMigration.operations
    ),
    backupOnApply: 'required',
    backupRetention: 'retain'
  },
  {
    ...literatureSmartCollectionsMigration,
    checksum: checksumMigrationPayload(
      literatureSmartCollectionsMigration.id,
      literatureSmartCollectionsMigration.statements,
      literatureSmartCollectionsMigration.verifiers,
      literatureSmartCollectionsMigration.operations
    ),
    backupOnApply: 'required',
    backupRetention: 'retain'
  },
  {
    ...literatureSmartPauseRunMigration,
    checksum: LITERATURE_SMART_PAUSE_RUN_CHECKSUM,
    backupOnApply: 'required',
    backupRetention: 'retain'
  },
  {
    ...journalAttributesMigration,
    checksum: checksumMigrationPayload(
      journalAttributesMigration.id,
      journalAttributesMigration.statements,
      journalAttributesMigration.verifiers,
      journalAttributesMigration.operations
    ),
    backupOnApply: 'required',
    backupRetention: 'retain'
  },
  {
    ...sessionReplayMigration,
    checksum: checksumMigrationPayload(
      sessionReplayMigration.id,
      sessionReplayMigration.statements,
      sessionReplayMigration.verifiers,
      sessionReplayMigration.operations
    ),
    backupOnApply: 'required',
    backupRetention: 'retain'
  },
  {
    ...pdfAnnotationSharingMigration,
    checksum: checksumMigrationPayload(
      pdfAnnotationSharingMigration.id,
      pdfAnnotationSharingMigration.statements,
      pdfAnnotationSharingMigration.verifiers,
      pdfAnnotationSharingMigration.operations
    ),
    foreignKeysDuringApply: 'disabled',
    backupOnApply: 'required',
    backupRetention: 'retain'
  },
  {
    ...pascalcaseTableNamesMigration,
    checksum: checksumMigrationPayload(
      pascalcaseTableNamesMigration.id,
      pascalcaseTableNamesMigration.statements,
      pascalcaseTableNamesMigration.verifiers,
      pascalcaseTableNamesMigration.operations
    ),
    foreignKeysDuringApply: 'disabled',
    backupOnApply: 'required',
    backupRetention: 'retain'
  },
  {
    ...literatureTranslationMigration,
    checksum: checksumMigrationPayload(
      literatureTranslationMigration.id,
      literatureTranslationMigration.statements,
      literatureTranslationMigration.verifiers,
      literatureTranslationMigration.operations
    ),
    backupOnApply: 'required',
    backupRetention: 'retain'
  },
  {
    ...literatureReadingStatusMigration,
    checksum: checksumMigrationPayload(
      literatureReadingStatusMigration.id,
      literatureReadingStatusMigration.statements,
      literatureReadingStatusMigration.verifiers,
      literatureReadingStatusMigration.operations
    ),
    backupOnApply: 'required',
    backupRetention: 'retain'
  },
  {
    ...literaturePersonalNoteSearchMigration,
    checksum: LITERATURE_PERSONAL_NOTE_SEARCH_CHECKSUM,
    backupOnApply: 'required',
    backupRetention: 'retain'
  },
  {
    ...literatureDoiIdentityMigration,
    checksum: LITERATURE_DOI_IDENTITY_CHECKSUM,
    backupOnApply: 'required',
    backupRetention: 'retain'
  },
  {
    ...slurmJobReliabilityMigration,
    checksum: checksumMigrationPayload(
      slurmJobReliabilityMigration.id,
      slurmJobReliabilityMigration.statements,
      slurmJobReliabilityMigration.verifiers,
      slurmJobReliabilityMigration.operations
    ),
    foreignKeysDuringApply: 'disabled',
    backupOnApply: 'required',
    backupRetention: 'retain'
  },
  {
    ...sessionDiscussionParentMigration,
    checksum: checksumMigrationPayload(
      sessionDiscussionParentMigration.id,
      sessionDiscussionParentMigration.statements,
      sessionDiscussionParentMigration.verifiers
    ),
    backupOnApply: 'required',
    backupRetention: 'retain'
  },
  {
    ...computeKubernetesWorkspaceMigration,
    checksum: checksumMigrationPayload(
      computeKubernetesWorkspaceMigration.id,
      computeKubernetesWorkspaceMigration.statements,
      computeKubernetesWorkspaceMigration.verifiers,
      computeKubernetesWorkspaceMigration.operations
    ),
    backupOnApply: 'required',
    backupRetention: 'retain'
  },
  {
    ...projectOptimizationPromptMigration,
    checksum: checksumMigrationPayload(
      projectOptimizationPromptMigration.id,
      projectOptimizationPromptMigration.statements,
      projectOptimizationPromptMigration.verifiers
    ),
    backupOnApply: 'required',
    backupRetention: 'retain'
  },
  {
    ...sessionSchedulesMigration,
    checksum: checksumMigrationPayload(
      sessionSchedulesMigration.id,
      sessionSchedulesMigration.statements,
      sessionSchedulesMigration.verifiers
    ),
    backupOnApply: 'required',
    backupRetention: 'retain'
  },
  {
    ...sessionHistoryMigration,
    checksum: checksumMigrationPayload(
      sessionHistoryMigration.id,
      sessionHistoryMigration.statements,
      sessionHistoryMigration.verifiers,
      sessionHistoryMigration.operations
    ),
    backupOnApply: 'required',
    backupRetention: 'retain'
  },
  {
    ...imageModelsMigration,
    foreignKeysDuringApply: 'disabled',
    checksum: checksumMigrationPayload(
      imageModelsMigration.id,
      imageModelsMigration.statements,
      imageModelsMigration.verifiers,
      imageModelsMigration.operations
    ),
    backupOnApply: 'required',
    backupRetention: 'retain'
  },
  {
    ...teamLiteratureLinksMigration,
    checksum: checksumMigrationPayload(
      teamLiteratureLinksMigration.id,
      teamLiteratureLinksMigration.statements,
      teamLiteratureLinksMigration.verifiers
    ),
    backupOnApply: 'required',
    backupRetention: 'retain'
  },
  {
    ...literatureCollectionSearchMigration,
    checksum: LITERATURE_COLLECTION_SEARCH_CHECKSUM,
    backupOnApply: 'required',
    backupRetention: 'retain'
  }
] as const satisfies readonly MigrationManifestEntry[]
// schema-locality: begin frozen-0001-repairs
const LEDGER_TABLE_DDL = `CREATE TABLE IF NOT EXISTS "_open_science_migrations" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "checksum" TEXT NOT NULL,
    "appliedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "_open_science_migrations_checksum_check"
      CHECK (length("checksum") = 64 AND "checksum" NOT GLOB '*[^0-9a-f]*')
);`
// schema-locality: end frozen-0001-repairs

type LedgerRow = { id: string; checksum: string }
type SqliteForeignKeyStateRow = { foreign_keys: bigint | number }
type SqliteDatabaseListRow = { name: string; file: string }
type SqliteIntegrityCheckRow = { integrity_check: string }
type SqliteForeignKeyListRow = {
  table: string
  from: string
  to: string
  on_delete: string
  on_update: string
}
type SqliteForeignKeyViolationRow = {
  table: string
  parent: string
}
type SqliteSchemaObjectRow = { type: string; name: string; tableName: string; sql: string | null }
type SqliteDifferenceRow = { different: bigint | number }
type DatabaseMigrationErrorCode = DatabaseStartupErrorCode

class DatabaseMigrationError extends Error {
  readonly name = 'DatabaseMigrationError'

  constructor(
    readonly code: DatabaseStartupErrorCode,
    message: string,
    readonly retryable: boolean,
    readonly migrationId?: string,
    options?: ErrorOptions
  ) {
    super(message, options)
  }
}

type SchemaMigrationResult = {
  from: string | null
  to: string
  applied: readonly string[]
  adoptedLegacy: boolean
}

type SchemaMigrationProgress = { phase: 'checking' } | { phase: 'migrating'; migrationId: string }

type DatabaseCompatibility = { sqliteVersion: string }

type DatabaseMigrationBackup = {
  migrationId: string
  path: string
  reused: boolean
}

type DatabaseMigrationBackupRetirement = {
  migrationId: string
  path?: string
  error?: unknown
}

type DatabaseVerificationMode = 'full' | 'fast'

type SchemaMigrationOptions = {
  databasePath?: string
  verificationMode?: DatabaseVerificationMode
  onProgress?: (progress: SchemaMigrationProgress) => void
  onCompatibilityVerified?: (compatibility: DatabaseCompatibility) => void
  onBackupReady?: (backup: DatabaseMigrationBackup) => void
  onBackupRetired?: (backup: DatabaseMigrationBackupRetirement) => void
  onBackupRetirementFailed?: (backup: DatabaseMigrationBackupRetirement) => void
  onCompleted?: (result: SchemaMigrationResult) => void
}

type MigrationManifestEntry = {
  id: string
  checksum: string
  statements: readonly string[]
  operations?: readonly SqliteMigrationOperation[]
  verifiers: MigrationVerifiers
  backupOnApply: 'required' | 'none'
  backupRetention: 'retain' | 'delete-after-success'
  foreignKeysDuringApply?: 'enabled' | 'disabled'
}

const verifyForeignKeyIntegrity = async (client: PrismaClient): Promise<void> => {
  const violations = await migrationSqlExecutor.query<SqliteForeignKeyViolationRow[]>(
    client,
    'PRAGMA foreign_key_check'
  )
  if (violations.length > 0) {
    throw new Error(
      `Database foreign-key integrity audit found orphaned relations: ${violations
        .map((violation) => `${violation.table}->${violation.parent}`)
        .join(', ')}.`
    )
  }
}

const verifyManagedFileVersionDomain = async (
  client: PrismaClient,
  options: { skipForeignKeyCheck?: boolean } = {}
): Promise<void> => {
  if (!options.skipForeignKeyCheck) {
    await verifyForeignKeyIntegrity(client)
  }
  // Repeated saves can durably reference a pending revision before the turn finalizes. Accept
  // that ancestry only within the same unfinished Agent ownership context, including crash staging.
  const violations = await migrationSqlExecutor.query<Array<{ kind: string; id: string }>>(
    client,
    `
    SELECT 'artifact-head' AS "kind", "lineage"."id" AS "id"
    FROM "ArtifactLineage" AS "lineage"
    WHERE "lineage"."currentVersionId" IS NOT NULL
      AND NOT EXISTS (
        SELECT 1 FROM "ArtifactVersion" AS "version"
        WHERE "version"."id" = "lineage"."currentVersionId"
          AND "version"."artifactId" = "lineage"."id"
          AND "version"."state" = 'finalized'
      )
    UNION ALL
    SELECT 'upload-head', "file"."id"
    FROM "UploadFile" AS "file"
    WHERE "file"."currentVersionId" IS NOT NULL
      AND NOT EXISTS (
        SELECT 1 FROM "UploadVersion" AS "version"
        WHERE "version"."id" = "file"."currentVersionId"
          AND "version"."uploadFileId" = "file"."id"
          AND "version"."state" = 'ready'
      )
    UNION ALL
    SELECT 'artifact-based-on', "version"."id"
    FROM "ArtifactVersion" AS "version"
    WHERE "version"."basedOnVersionId" IS NOT NULL
      AND NOT EXISTS (
        SELECT 1 FROM "ArtifactVersion" AS "parent"
        WHERE "parent"."id" = "version"."basedOnVersionId"
          AND "parent"."artifactId" = "version"."artifactId"
          AND "parent"."versionNumber" < "version"."versionNumber"
          AND (
            "parent"."state" = 'finalized'
            OR (
              "parent"."state" = 'pending'
              AND "version"."state" IN ('staging', 'pending')
              AND "parent"."originKind" = 'agent_generated'
              AND "version"."originKind" = 'agent_generated'
              AND "parent"."artifactRunId" = "version"."artifactRunId"
              AND "parent"."rootFrameId" = "version"."rootFrameId"
              AND "parent"."agentFrameId" = "version"."agentFrameId"
              AND "parent"."messageBranchId" = "version"."messageBranchId"
              AND "parent"."runtimeSegmentId" = "version"."runtimeSegmentId"
              AND "parent"."promptMessageId" = "version"."promptMessageId"
            )
          )
      )
    UNION ALL
    SELECT 'upload-based-on', "version"."id"
    FROM "UploadVersion" AS "version"
    WHERE "version"."basedOnVersionId" IS NOT NULL
      AND NOT EXISTS (
        SELECT 1 FROM "UploadVersion" AS "parent"
        WHERE "parent"."id" = "version"."basedOnVersionId"
          AND "parent"."uploadFileId" = "version"."uploadFileId"
          AND "parent"."state" = 'ready'
          AND "parent"."versionNumber" < "version"."versionNumber"
      )
    LIMIT 1
  `
  )
  if (violations.length > 0) {
    throw new Error(
      `Managed file version domain audit failed for ${violations[0]!.kind}: ${violations[0]!.id}`
    )
  }
}

const RETAINED_DATABASE_MIGRATION_BACKUP_LIMIT = 2

type DatabaseMigrationBackupRetirementScope = {
  throughMigrationId: string
  includeDeleteAfterSuccess: boolean
}

const runMigrationVerifiers = async (
  client: PrismaClient,
  verifiers: MigrationVerifiers,
  allowedSuffixChecks: AllowedSuffixCheckConstraints = {},
  currentTableNames: ReadonlySet<string> = new Set(),
  options: { skipForeignKeyDataCheck?: boolean } = {}
): Promise<void> => {
  let checkedExistingTables: ReadonlySet<string> | undefined
  for (const verifier of verifiers) {
    switch (verifier.kind) {
      case 'runtime-schema-baseline':
        if (
          verifier.contract.length !== RUNTIME_SCHEMA_BASELINE_CONTRACT.length ||
          verifier.contract.some((item, index) => item !== RUNTIME_SCHEMA_BASELINE_CONTRACT[index])
        ) {
          throw new Error('Migration verification found an unsupported baseline contract.')
        }
        await verifyRuntimeSchemaBaseline(client, allowedSuffixChecks)
        break
      case 'table-exists': {
        if (currentTableNames.has(verifier.table)) break
        if (!checkedExistingTables) {
          const pendingTables = [
            ...new Set(
              verifiers.flatMap((entry) =>
                entry.kind === 'table-exists' && !currentTableNames.has(entry.table)
                  ? [entry.table]
                  : []
              )
            )
          ]
          const placeholders = pendingTables.map(() => '?').join(', ')
          const rows = await migrationSqlExecutor.query<Array<{ name: string }>>(
            client,
            `SELECT "name" FROM "sqlite_schema"
             WHERE "type" = 'table' AND "name" IN (${placeholders})`,
            ...pendingTables
          )
          checkedExistingTables = new Set(rows.map((row) => row.name))
        }
        if (!checkedExistingTables.has(verifier.table)) {
          throw new Error(`Migration verification found missing table ${verifier.table}.`)
        }
        break
      }
      case 'column-exists': {
        if (currentTableNames.has(verifier.table)) break
        const quotedTable = `"${verifier.table.replaceAll('"', '""')}"`
        const columns = await migrationSqlExecutor.query<Array<{ name: string }>>(
          client,
          `PRAGMA table_info(${quotedTable})`
        )
        if (!columns.some((column) => column.name === verifier.column)) {
          throw new Error(
            `Migration verification found missing column ${verifier.table}.${verifier.column}.`
          )
        }
        break
      }
      case 'foreign-key-exists': {
        if (currentTableNames.has(verifier.table)) break
        const quotedTable = `"${verifier.table.replaceAll('"', '""')}"`
        const foreignKeys = await migrationSqlExecutor.query<SqliteForeignKeyListRow[]>(
          client,
          `PRAGMA foreign_key_list(${quotedTable})`
        )
        const exists = foreignKeys.some(
          (foreignKey) =>
            foreignKey.from === verifier.column &&
            foreignKey.table === verifier.referencedTable &&
            foreignKey.to === verifier.referencedColumn &&
            foreignKey.on_delete.toUpperCase() === verifier.onDelete.toUpperCase() &&
            foreignKey.on_update.toUpperCase() === verifier.onUpdate.toUpperCase()
        )
        if (!exists) {
          throw new Error(
            `Migration verification found missing foreign key ${verifier.table}.${verifier.column} -> ${verifier.referencedTable}.${verifier.referencedColumn}.`
          )
        }
        if (!options.skipForeignKeyDataCheck) {
          const violations = await migrationSqlExecutor.query<Array<{ table: string }>>(
            client,
            `PRAGMA foreign_key_check(${quotedTable})`
          )
          if (violations.length > 0) {
            throw new Error(
              `Migration verification found foreign-key violations in ${verifier.table}.`
            )
          }
        }
        break
      }
      case 'check-constraints-exist': {
        for (const table of verifier.tables) {
          if (currentTableNames.has(table.table)) continue
          const rows = await migrationSqlExecutor.query<Array<{ sql: string | null }>>(
            client,
            `SELECT "sql" FROM "sqlite_schema" WHERE "type" = 'table' AND "name" = ?`,
            table.table
          )
          const tableSql = rows[0]?.sql
          if (
            !tableSql ||
            table.constraints.some(({ name, expression }) => {
              const upgradedExpressions = allowedSuffixChecks[table.table]?.[name]
              return (
                !tableSql.includes(`CONSTRAINT "${name}" CHECK (${expression})`) &&
                !(
                  upgradedExpressions &&
                  (Array.isArray(upgradedExpressions)
                    ? upgradedExpressions
                    : [upgradedExpressions]
                  ).some((candidate) =>
                    tableSql.includes(`CONSTRAINT "${name}" CHECK (${candidate})`)
                  )
                )
              )
            })
          ) {
            throw new Error(
              `Migration verification found missing CHECK constraints in ${table.table}.`
            )
          }
        }
        break
      }
      case 'indexes-absent': {
        for (const name of verifier.names) {
          const rows = await migrationSqlExecutor.query<Array<{ name: string }>>(
            client,
            `SELECT "name" FROM "sqlite_schema" WHERE "type" = 'index' AND "name" = ?`,
            name
          )
          if (rows.length > 0)
            throw new Error(`Migration verification found unexpected index ${name}.`)
        }
        break
      }
      case 'indexes-exist': {
        const normalizeIndexSql = (value: string): string =>
          value
            .replace(
              /^CREATE (UNIQUE )?INDEX IF NOT EXISTS /i,
              (_match, unique: string | undefined) => `CREATE ${unique ?? ''}INDEX `
            )
            .replaceAll(/\s+/g, ' ')
            .replace(/;$/, '')
            .trim()
        for (const index of verifier.indexes) {
          const tableName = index.sql.match(/\bON\s+"([^"]+)"/i)?.[1]
          if (tableName && currentTableNames.has(tableName)) continue
          const rows = await migrationSqlExecutor.query<Array<{ sql: string | null }>>(
            client,
            `SELECT "sql" FROM "sqlite_schema" WHERE "type" = 'index' AND "name" = ?`,
            index.name
          )
          if (!rows[0]?.sql || normalizeIndexSql(rows[0].sql) !== normalizeIndexSql(index.sql)) {
            throw new Error(`Migration verification found missing index ${index.name}.`)
          }
        }
        break
      }
      case 'foreign-key-integrity':
        await verifyForeignKeyIntegrity(client)
        break
      case 'managed-file-version-domain':
        await verifyManagedFileVersionDomain(client)
        break
      case 'sqlite-schema-objects-exist': {
        const rows = await migrationSqlExecutor.query<
          Array<{ type: string; name: string; sql: string | null }>
        >(
          client,
          `SELECT "type", "name", "sql" FROM "sqlite_schema"
           WHERE "name" IN (${verifier.objects.map(() => '?').join(', ')})`,
          ...verifier.objects.map(({ name }) => name)
        )
        const actual = new Map(rows.map((row) => [row.name, row]))
        for (const expected of verifier.objects) {
          const row = actual.get(expected.name)
          if (
            !row ||
            row.type !== expected.type ||
            normalizeSchemaObjectSql(row.sql) !== normalizeSchemaObjectSql(expected.sql)
          ) {
            throw new Error(
              `Migration verification found missing or incompatible schema object ${expected.name}.`
            )
          }
        }
        break
      }
      case 'table-value-equals': {
        const table = quoteSqliteIdentifier(verifier.table)
        const keyColumn = quoteSqliteIdentifier(verifier.keyColumn)
        const valueColumn = quoteSqliteIdentifier(verifier.valueColumn)
        const rows = await migrationSqlExecutor.query<
          Array<{ value: bigint | number | string | null }>
        >(
          client,
          `SELECT ${valueColumn} AS "value" FROM ${table} WHERE ${keyColumn} = ? LIMIT 2`,
          verifier.keyValue
        )
        if (rows.length !== 1 || String(rows[0]?.value) !== String(verifier.expectedValue)) {
          throw new Error(
            `Migration verification found an incompatible value in ${verifier.table}.${verifier.valueColumn}.`
          )
        }
        break
      }
    }
  }
}

const currentApplicationSchemaExtensions = {
  tableNames: [
    ...MEMORY_AUXILIARY_TABLE_NAMES,
    'ComputeJobOperation',
    'ContentBlob',
    'LiteratureItem',
    'LiteratureAttachment',
    'LiteratureAttachmentVersion',
    'LiteratureCreator',
    'LiteratureItemCreator',
    'LiteratureIdentifier',
    'LiteratureInboxCandidate',
    'LiteratureSourceRecord',
    'LiteratureCollection',
    'LiteratureCollectionItem',
    'ProjectLiterature',
    'ArtifactLiteratureManifest'
  ],
  indexNames: [
    'ComputeJobOperation_jobId_kind_key',
    'ComputeJobOperation_kind_phase_eligibleAt_createdAt_idx',
    'ComputeJobOperation_kind_phase_claimExpiresAt_idx'
  ],
  triggerNames: MEMORY_AUXILIARY_SCHEMA_OBJECTS.flatMap(({ type, name }) =>
    type === 'trigger' ? [name] : []
  )
} as const

type ApplicationSchemaVerificationOptions = Readonly<{
  verifyIntegrity?: boolean
  verifyForeignKeyData?: boolean
}>

const CURRENT_APPLICATION_TABLE_SET: ReadonlySet<string> = new Set(CURRENT_RUNTIME_SCHEMA_TABLES)

const verifyCurrentApplicationSchema = async (
  client: PrismaClient,
  options: ApplicationSchemaVerificationOptions = {}
): Promise<void> => {
  await verifyCurrentRuntimeSchema(client, currentApplicationSchemaExtensions, {
    verifyIntegrity: options.verifyIntegrity ?? true
  })
  // CURRENT_SCHEMA_TARGET strictly verifies all columns, CHECKs, FKs, and indexes of all 87 Prisma
  // tables above; only the non-Prisma FTS virtual table, triggers, and config table remain here.
  await runMigrationVerifiers(
    client,
    agentMemoryProjectScopeMigration.verifiers,
    NUMERIC_AND_NULL_ALLOWED_SUFFIX_CHECKS,
    CURRENT_APPLICATION_TABLE_SET,
    { skipForeignKeyDataCheck: true }
  )
  if (options.verifyForeignKeyData !== false) {
    await verifyForeignKeyIntegrity(client)
  }
}

const readLedger = async (client: PrismaClient): Promise<LedgerRow[]> => {
  const table = await client.$queryRaw<Array<{ name: string }>>`
    SELECT "name" FROM "sqlite_schema"
    WHERE "type" = 'table' AND "name" = '_open_science_migrations'
  `
  if (table.length === 0) return []
  return client.$queryRaw<LedgerRow[]>`
    SELECT "id", "checksum" FROM "_open_science_migrations" ORDER BY "id"
  `
}

const hasApplicationTables = async (client: PrismaClient): Promise<boolean> => {
  const rows = await client.$queryRaw<Array<{ name: string }>>`
    SELECT "name" FROM "sqlite_schema"
    WHERE "type" = 'table'
      AND "name" NOT LIKE 'sqlite_%'
      AND "name" <> '_open_science_migrations'
    LIMIT 1
  `
  return rows.length > 0
}

const readMainDatabasePath = async (client: PrismaClient): Promise<string | undefined> => {
  const databases = await migrationSqlExecutor.query<SqliteDatabaseListRow[]>(
    client,
    'PRAGMA database_list'
  )
  const path = databases.find((database) => database.name === 'main')?.file.trim()
  return path || undefined
}

const pathExists = async (path: string): Promise<boolean> => {
  try {
    await access(path)
    return true
  } catch {
    return false
  }
}

const quoteSqliteIdentifier = (value: string): string => `"${value.replaceAll('"', '""')}"`

const readSnapshotTableNames = (
  client: PrismaClient,
  schema: 'main' | '_open_science_backup'
): Promise<Array<{ name: string }>> =>
  migrationSqlExecutor.query(
    client,
    `SELECT "name" FROM "${schema}"."sqlite_schema"
     WHERE "type" = 'table'
       AND ("name" NOT LIKE 'sqlite_%' OR "name" = 'sqlite_sequence')
     ORDER BY "name"`
  )

const readSnapshotSchema = (
  client: PrismaClient,
  schema: 'main' | '_open_science_backup'
): Promise<SqliteSchemaObjectRow[]> =>
  migrationSqlExecutor.query(
    client,
    `SELECT "type", "name", "tbl_name" AS "tableName", "sql"
     FROM "${schema}"."sqlite_schema"
     WHERE "name" NOT LIKE 'sqlite_%' OR "name" = 'sqlite_sequence'
     ORDER BY "type", "name"`
  )

const snapshotTableDiffers = async (client: PrismaClient, tableName: string): Promise<boolean> => {
  const table = quoteSqliteIdentifier(tableName)
  const columns = await migrationSqlExecutor.query<Array<{ name: string }>>(
    client,
    `PRAGMA "main".table_xinfo(${table})`
  )
  if (columns.length === 0) return true
  const projection = columns.map(({ name }) => quoteSqliteIdentifier(name)).join(', ')
  const rows = await migrationSqlExecutor.query<SqliteDifferenceRow[]>(
    client,
    `WITH "current_rows" AS (
       SELECT ${projection}, COUNT(*) FROM "main".${table} GROUP BY ${projection}
     ), "backup_rows" AS (
       SELECT ${projection}, COUNT(*) FROM "_open_science_backup".${table} GROUP BY ${projection}
     )
     SELECT (
       EXISTS(SELECT * FROM "current_rows" EXCEPT SELECT * FROM "backup_rows")
       OR EXISTS(SELECT * FROM "backup_rows" EXCEPT SELECT * FROM "current_rows")
     ) AS "different"`
  )
  return Number(rows[0]?.different ?? 1) !== 0
}

const verifyDatabaseMigrationBackup = async (client: PrismaClient, path: string): Promise<void> => {
  let attached = false
  let failure: unknown
  try {
    await migrationSqlExecutor.execute(client, 'ATTACH DATABASE ? AS "_open_science_backup"', path)
    attached = true
    const [integrity, currentTables, backupTables, currentSchema, backupSchema] = await Promise.all(
      [
        migrationSqlExecutor.query<SqliteIntegrityCheckRow[]>(
          client,
          'PRAGMA "_open_science_backup".integrity_check'
        ),
        readSnapshotTableNames(client, 'main'),
        readSnapshotTableNames(client, '_open_science_backup'),
        readSnapshotSchema(client, 'main'),
        readSnapshotSchema(client, '_open_science_backup')
      ]
    )
    if (integrity.length !== 1 || integrity[0]?.integrity_check !== 'ok') {
      throw new DatabaseValidationError(
        'The existing database migration backup failed SQLite integrity_check.',
        { kind: 'backup-integrity-check-failed', actual: integrity }
      )
    }
    if (JSON.stringify(currentSchema) !== JSON.stringify(backupSchema)) {
      throw new DatabaseValidationError(
        'The existing database migration backup does not match the current schema.',
        { kind: 'backup-schema-mismatch', expected: currentSchema, actual: backupSchema }
      )
    }
    if (
      currentTables.map(({ name }) => name).join('\n') !==
      backupTables.map(({ name }) => name).join('\n')
    ) {
      throw new DatabaseValidationError(
        'The existing database migration backup does not contain the current tables.',
        { kind: 'backup-table-set-mismatch', expected: currentTables, actual: backupTables }
      )
    }
    for (const { name } of currentTables) {
      if (await snapshotTableDiffers(client, name)) {
        throw new DatabaseValidationError(
          `The existing database migration backup does not match the current contents of ${name}.`,
          { kind: 'backup-content-mismatch', table: name }
        )
      }
    }
  } catch (error) {
    failure = error
  }
  if (attached) {
    try {
      await migrationSqlExecutor.execute(client, 'DETACH DATABASE "_open_science_backup"')
    } catch (error) {
      failure ??= error
    }
  }
  if (failure) throw failure
}

const createDatabaseMigrationBackup = async (
  client: PrismaClient,
  databasePath: string,
  migrationId: string
): Promise<DatabaseMigrationBackup> => {
  const path = `${databasePath}.before-${migrationId}.backup`
  if (await pathExists(path)) {
    await verifyDatabaseMigrationBackup(client, path)
    return { migrationId, path, reused: true }
  }

  const temporaryPath = `${path}.tmp`
  await rm(temporaryPath, { force: true })
  try {
    // SQLite owns the snapshot so WAL contents are included; rename publishes only a complete backup.
    await migrationSqlExecutor.execute(client, 'VACUUM INTO ?', temporaryPath)
    await rename(temporaryPath, path)
  } catch (error) {
    await rm(temporaryPath, { force: true }).catch(() => undefined)
    throw error
  }
  return { migrationId, path, reused: false }
}

const retireDatabaseMigrationBackups = async (
  client: PrismaClient,
  manifest: readonly MigrationManifestEntry[],
  options: SchemaMigrationOptions,
  scope: DatabaseMigrationBackupRetirementScope
): Promise<void> => {
  const boundaryIndex = manifest.findIndex((migration) => migration.id === scope.throughMigrationId)
  if (boundaryIndex < 0) {
    throw new Error(`Unknown database backup retention boundary ${scope.throughMigrationId}.`)
  }
  const retainedCandidates = manifest
    .slice(0, boundaryIndex + 1)
    .filter(
      (migration) =>
        migration.backupOnApply === 'required' && migration.backupRetention === 'retain'
    )
  const manifestRetainedMigrationIds = new Set(
    retainedCandidates
      .slice(-RETAINED_DATABASE_MIGRATION_BACKUP_LIMIT)
      .map((migration) => migration.id)
  )
  const retirementCandidates = (
    retainedMigrationIds: ReadonlySet<string>
  ): readonly MigrationManifestEntry[] =>
    manifest
      .slice(0, boundaryIndex + 1)
      .filter(
        (migration) =>
          (scope.includeDeleteAfterSuccess &&
            migration.backupRetention === 'delete-after-success') ||
          (migration.backupOnApply === 'required' &&
            migration.backupRetention === 'retain' &&
            !retainedMigrationIds.has(migration.id))
      )
  const manifestRetired = retirementCandidates(manifestRetainedMigrationIds)
  if (manifestRetired.length === 0) return

  let databasePath: string
  try {
    const resolvedDatabasePath = options.databasePath ?? (await readMainDatabasePath(client))
    if (!resolvedDatabasePath) {
      throw new Error('The database backup retention path is unavailable.')
    }
    databasePath = resolvedDatabasePath
  } catch (error) {
    for (const migration of manifestRetired) {
      try {
        options.onBackupRetirementFailed?.({ migrationId: migration.id, error })
      } catch {
        // A diagnostic sink failure must not block an otherwise valid database.
      }
    }
    return
  }

  // Retain the newest backups that actually exist. A history bridge may create an older backup
  // after newer ledger entries are already present, and that recovery point must survive startup.
  let existingDirectoryEntries: Set<string> | undefined
  try {
    existingDirectoryEntries = new Set(await readdir(dirname(databasePath)))
  } catch {
    existingDirectoryEntries = undefined
  }
  const existingRetainedCandidates: MigrationManifestEntry[] = []
  for (const migration of retainedCandidates) {
    const candidatePath = `${databasePath}.before-${migration.id}.backup`
    const exists = existingDirectoryEntries
      ? existingDirectoryEntries.has(basename(candidatePath))
      : await pathExists(candidatePath)
    if (exists) existingRetainedCandidates.push(migration)
  }
  const retainedMigrationIds = new Set(
    existingRetainedCandidates
      .slice(-RETAINED_DATABASE_MIGRATION_BACKUP_LIMIT)
      .map((migration) => migration.id)
  )
  const retired = retirementCandidates(retainedMigrationIds)
  if (retired.length === 0) return
  for (const migration of retired) {
    const path = `${databasePath}.before-${migration.id}.backup`
    if (existingDirectoryEntries && !existingDirectoryEntries.has(basename(path))) continue
    try {
      await rm(path)
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') continue
      try {
        options.onBackupRetirementFailed?.({ migrationId: migration.id, path, error })
      } catch {
        // A diagnostic sink failure must not block an otherwise valid database.
      }
      continue
    }
    try {
      options.onBackupRetired?.({ migrationId: migration.id, path })
    } catch {
      // A diagnostic sink failure must not invalidate completed backup retirement.
    }
  }
}

const validateLedger = (
  ledger: readonly LedgerRow[],
  manifest: readonly MigrationManifestEntry[]
): number => {
  if (manifest.length === 0 || manifest[0]?.id !== BASELINE_ID) {
    throw new Error(`The application migration manifest must start with ${BASELINE_ID}.`)
  }
  for (let index = 1; index < manifest.length; index += 1) {
    if (manifest[index - 1]!.id >= manifest[index]!.id) {
      throw new Error('The application migration manifest is not strictly ordered.')
    }
  }

  const sharedLength = Math.min(ledger.length, manifest.length)
  for (let index = 0; index < sharedLength; index += 1) {
    const applied = ledger[index]!
    const expected = manifest[index]!
    if (applied.id !== expected.id) {
      throw new DatabaseMigrationError(
        'database_history_invalid',
        'The database migration history is missing, reordered, or foreign to this application.',
        false,
        applied.id
      )
    }
    if (applied.checksum !== expected.checksum) {
      throw new DatabaseMigrationError(
        'database_history_invalid',
        'An applied database migration does not match this application.',
        false,
        applied.id
      )
    }
  }
  if (ledger.length > manifest.length) {
    const newerMigration = ledger[manifest.length]!
    throw new DatabaseMigrationError(
      'database_newer_than_app',
      'The database was updated by a newer version of Open-Science.',
      false,
      newerMigration.id
    )
  }

  return ledger.length
}

const readForeignKeyState = async (client: PrismaClient): Promise<number> => {
  const rows = await migrationSqlExecutor.query<SqliteForeignKeyStateRow[]>(
    client,
    'PRAGMA foreign_keys'
  )
  return Number(rows[0]?.foreign_keys ?? 0)
}

const setForeignKeys = async (client: PrismaClient, enabled: boolean): Promise<void> => {
  await migrationSqlExecutor.execute(client, `PRAGMA foreign_keys = ${enabled ? 'ON' : 'OFF'}`)
  if ((await readForeignKeyState(client)) !== Number(enabled)) {
    throw new Error(
      `SQLite schema migration could not ${enabled ? 'restore' : 'disable'} foreign-key enforcement.`
    )
  }
}

type DatabaseFailurePhase = 'open' | 'migration' | 'validation'

const classifyDatabaseFailure = (
  error: unknown,
  phase: DatabaseFailurePhase,
  migrationId: string = BASELINE_ID
): DatabaseMigrationError => {
  if (error instanceof DatabaseMigrationError) return error

  let engineCode = ''
  try {
    if ((typeof error === 'object' && error !== null) || typeof error === 'function') {
      const code = Reflect.get(error, 'code')
      if (typeof code === 'string') engineCode = code
    }
  } catch {
    // Classification remains fail-closed when a hostile error object cannot be inspected.
  }
  const detail = `${error instanceof Error ? error.message : String(error)} ${engineCode}`
  const transient =
    /SQLITE_(?:BUSY|LOCKED|IOERR|FULL|READONLY|CANTOPEN)|database(?: table| schema)? is locked|unable to open (?:the )?database file|database or disk is full|attempt to write a readonly database|disk I\/O|EACCES|EPERM|permission denied/i.test(
      detail
    )
  const runtimeUnavailable =
    /query engine|libquery_engine|dynamic librar|shared object|dlopen/i.test(detail)
  const validationFailure =
    (phase === 'validation' && !transient) ||
    error instanceof DatabaseValidationError ||
    /CHECK constraint failed|FOREIGN KEY constraint failed|classification blocked|unsupported value|unknown columns?|row-count mismatch|foreign-key violation|baseline verification/i.test(
      detail
    )

  if (runtimeUnavailable) {
    return new DatabaseMigrationError(
      'database_runtime_unavailable',
      'This installation cannot load its database runtime.',
      false,
      migrationId,
      { cause: error }
    )
  }
  if (validationFailure) {
    return new DatabaseMigrationError(
      'database_validation_failed',
      error instanceof DatabaseValidationError &&
        error.data.kind === 'literature-doi-identity-alias-conflict'
        ? error.message
        : 'The existing database does not satisfy the required schema contract.',
      false,
      migrationId,
      { cause: error }
    )
  }
  if (phase !== 'migration') {
    return new DatabaseMigrationError(
      'database_open_failed',
      'Open-Science could not open its database.',
      transient,
      undefined,
      { cause: error }
    )
  }
  return new DatabaseMigrationError(
    'database_migration_failed',
    'Open-Science could not update its database. Existing data was not reset.',
    transient,
    migrationId,
    { cause: error }
  )
}

const insertLedgerRow = async (
  client: PrismaClient,
  migration: MigrationManifestEntry
): Promise<void> => {
  await migrationSqlExecutor.execute(client, LEDGER_TABLE_DDL)
  await client.$executeRaw`
    INSERT INTO "_open_science_migrations" ("id", "checksum")
    VALUES (${migration.id}, ${migration.checksum})
  `
}

const hasOnlyDeferredPreviewStateForeignKeyViolations = async (
  client: PrismaClient,
  error: unknown
): Promise<boolean> => {
  // This is a one-off bridge to the checksum-pinned 0005 repair below. Future suffix FKs must not
  // copy this deferral: they need their own explicit migration and fail-closed adoption contract.
  if (
    !(error instanceof DatabaseValidationError) ||
    error.data.kind !== 'foreign-key-violation' ||
    error.data.table !== 'ProjectPreviewState'
  ) {
    return false
  }
  const violations = await migrationSqlExecutor.query<SqliteForeignKeyViolationRow[]>(
    client,
    'PRAGMA foreign_key_check'
  )
  return (
    violations.length > 0 &&
    violations.every(
      (violation) => violation.table === 'ProjectPreviewState' && violation.parent === 'Project'
    )
  )
}

const applyBaselineMigration = async (
  client: PrismaClient,
  migration: MigrationManifestEntry,
  deferPreviewStateForeignKeyViolations: boolean,
  allowedSuffixChecks: AllowedSuffixCheckConstraints,
  canAdoptCurrentSchema: boolean,
  recordMigration: typeof insertLedgerRow,
  legacySchemaExtensions: Parameters<typeof prepareRuntimeSchemaBaseline>[1] = {}
): Promise<void> => {
  let prepared: Awaited<ReturnType<typeof prepareRuntimeSchemaBaseline>>
  try {
    prepared = await prepareRuntimeSchemaBaseline(client, legacySchemaExtensions)
  } catch (error) {
    throw classifyDatabaseFailure(error, 'validation', migration.id)
  }
  if (prepared.verificationTarget === 'current' && !canAdoptCurrentSchema) {
    throw classifyDatabaseFailure(
      new Error('Current schema adoption requires its versioned migration manifest.'),
      'validation',
      migration.id
    )
  }
  const disableForeignKeys = prepared.pendingCheckConstraints.length > 0
  let foreignKeysWereEnabled = false
  let migrationFailure: unknown
  try {
    foreignKeysWereEnabled = disableForeignKeys && (await readForeignKeyState(client)) === 1
    if (foreignKeysWereEnabled) await setForeignKeys(client, false)
    await client.$transaction(
      async (transaction) => {
        const transactionClient = transaction as unknown as PrismaClient
        try {
          await applyRuntimeSchemaBaseline(transactionClient, prepared)
        } catch (error) {
          if (
            !deferPreviewStateForeignKeyViolations ||
            !(await hasOnlyDeferredPreviewStateForeignKeyViolations(transactionClient, error))
          ) {
            throw error
          }
          // The pinned 0005 suffix owns pruning these rows before the migration run completes.
        }
        if (prepared.verificationTarget === 'baseline') {
          await runMigrationVerifiers(transactionClient, migration.verifiers, allowedSuffixChecks)
        }
        await recordMigration(transactionClient, migration)
      },
      { timeout: MIGRATION_TRANSACTION_TIMEOUT_MS }
    )
  } catch (error) {
    migrationFailure = error
  }

  let restoreFailure: unknown
  try {
    if (foreignKeysWereEnabled) await setForeignKeys(client, true)
  } catch (error) {
    restoreFailure = error
  }

  if (migrationFailure && restoreFailure) {
    throw classifyDatabaseFailure(
      new AggregateError(
        [migrationFailure, restoreFailure],
        `Database migration failed and foreign-key enforcement could not be restored: ${migrationFailure instanceof Error ? migrationFailure.message : String(migrationFailure)}`
      ),
      'migration',
      migration.id
    )
  }
  if (migrationFailure) {
    throw classifyDatabaseFailure(migrationFailure, 'migration', migration.id)
  }
  if (restoreFailure) throw classifyDatabaseFailure(restoreFailure, 'migration', migration.id)
}

const applyManifestMigration = async (
  client: PrismaClient,
  migration: MigrationManifestEntry,
  recordMigration: typeof insertLedgerRow,
  options: {
    repairVisionEvidenceReference?: boolean
    repairLiteratureManifestReference?: boolean
    replaceLegacyLedgerRow?: Readonly<{ id: string; checksum: string }>
  } = {}
): Promise<void> => {
  const preserveCurrentSchema = await hasCurrentManagedFileVersionFoundation(client)
  const hasSlurmColumns = async (table: string): Promise<boolean> => {
    const columns = await migrationSqlExecutor.query<Array<{ name: string }>>(
      client,
      `PRAGMA table_info("${table}")`
    )
    return columns.some(({ name }) => SLURM_JOB_RELIABILITY_ADDED_COLUMNS[table]?.includes(name))
  }
  // These two frozen rebuilds need adaptation only when an earlier current-schema adoption has
  // already introduced Slurm diagnostics. Otherwise retain their original replay boundaries.
  const preservesSlurmColumns =
    preserveCurrentSchema &&
    (migration.id === computeJobRemoteCleanupMigration.id
      ? (await hasSlurmColumns('ComputeJob')) || (await hasSlurmColumns('ComputeJobOperation'))
      : migration.id === computeJobHarvestRetryMigration.id &&
        (await hasSlurmColumns('ComputeJob')))
  const canAdaptCurrentSchema =
    preserveCurrentSchema &&
    migration.id !== managedFileVersionFoundationMigration.id &&
    (migration.id < managedFileVersionFoundationMigration.id ||
      migration.id === numericAndNullConstraintsMigration.id ||
      preservesSlurmColumns ||
      (migration.id === slurmJobReliabilityMigration.id &&
        (
          await migrationSqlExecutor.query<{ name: string }[]>(
            client,
            'PRAGMA table_info("ComputeJob")'
          )
        ).some(({ name }) => name === 'kubernetesWorkspace'))) &&
    MIGRATION_MANIFEST.some(
      (candidate) => candidate.id === migration.id && candidate.checksum === migration.checksum
    )
  const canVerifyAsCurrentSchema = canAdaptCurrentSchema
  const adapted = canAdaptCurrentSchema
    ? await adaptMigrationOperationsForCurrentSchema(client, migration.operations ?? [])
    : { operations: migration.operations ?? [], currentTableNames: [] }
  const currentTableNames = new Set(adapted.currentTableNames)
  // An unledgered current schema can already carry 0028's stronger CHECKs. Accept that exact
  // immutable suffix while verifying older steps, so their ALTERs are not replayed over it.
  const allowedCheckUpgrades = mergeAllowedSuffixChecks(
    migration.id < imageModelsMigration.id ? IMAGE_MODELS_ALLOWED_SUFFIX_CHECKS : {},
    migration.id < numericAndNullConstraintsMigration.id
      ? NUMERIC_AND_NULL_ALLOWED_SUFFIX_CHECKS
      : {},
    migration.id < classificationUsageMigration.id ? CLASSIFICATION_ALLOWED_SUFFIX_CHECKS : {},
    migration.id < slurmJobReliabilityMigration.id
      ? SLURM_JOB_RELIABILITY_ALLOWED_SUFFIX_CHECKS
      : {}
  )
  const verifyMigrationTarget = async (targetClient: PrismaClient): Promise<void> => {
    if (
      migration.id === literatureFoundationMigration.id &&
      migration.checksum === LITERATURE_FOUNDATION_CHECKSUM
    ) {
      // An unledgered current database may already use the successor's source ownership keys.
      // Verify that exact generated table contract before accepting the frozen foundation.
      let currentSources = false
      try {
        await verifyCurrentRuntimeSchemaTables(targetClient, ['LiteratureSourceRecord'])
        currentSources = true
      } catch (error) {
        if (
          classifyDatabaseFailure(error, 'validation', migration.id).code !==
          'database_validation_failed'
        )
          throw error
      }
      if (currentSources) {
        await runMigrationVerifiers(
          targetClient,
          migration.verifiers,
          allowedCheckUpgrades,
          new Set(['LiteratureSourceRecord'])
        )
        return
      }
    }
    if (migration.id === pdfAnnotationsMigration.id) {
      const columns = await migrationSqlExecutor.query<{ name: string }[]>(
        targetClient,
        'PRAGMA table_info("pdf_annotations")'
      )
      if (columns.some((column) => column.name === 'documentId')) {
        await verifyCurrentRuntimeSchemaTables(
          targetClient,
          ['pdf_annotations', 'pdf_annotation_imports'],
          pdfAnnotationSharingMigration.statements
        )
        return
      }
    }
    if (!canVerifyAsCurrentSchema) {
      await runMigrationVerifiers(targetClient, migration.verifiers, allowedCheckUpgrades)
      return
    }
    await verifyCurrentRuntimeSchemaTables(targetClient, adapted.currentTableNames)
    await runMigrationVerifiers(
      targetClient,
      migration.verifiers,
      allowedCheckUpgrades,
      currentTableNames
    )
    if (migration.id === projectPreviewStateOwnerFkMigration.id) {
      await runMigrationVerifiers(targetClient, migration.verifiers, allowedCheckUpgrades)
    }
  }
  const disableForeignKeys =
    migration.foreignKeysDuringApply === 'disabled' ||
    (canAdaptCurrentSchema && (migration.operations?.length ?? 0) > 0)
  let foreignKeysWereEnabled = false
  let migrationFailure: unknown
  try {
    foreignKeysWereEnabled = disableForeignKeys && (await readForeignKeyState(client)) === 1
    if (foreignKeysWereEnabled) await setForeignKeys(client, false)
    await client.$transaction(
      async (transaction) => {
        const transactionClient = transaction as unknown as PrismaClient
        if (options.replaceLegacyLedgerRow) {
          const removed = await migrationSqlExecutor.execute(
            transactionClient,
            'DELETE FROM "_open_science_migrations" WHERE "id" = ? AND "checksum" = ?',
            options.replaceLegacyLedgerRow.id,
            options.replaceLegacyLedgerRow.checksum
          )
          if (removed !== 1) {
            throw new DatabaseMigrationError(
              'database_history_invalid',
              'The fork database migration row changed before its atomic replacement.',
              false,
              options.replaceLegacyLedgerRow.id
            )
          }
        }
        // A pre-ledger build may already have emitted the current generated schema. When this
        // migration's complete verifier contract is already satisfied, adopt its immutable ledger
        // identity without replaying non-idempotent SQLite ALTER TABLE statements.
        let contractAlreadySatisfied = false
        try {
          await verifyMigrationTarget(transactionClient)
          contractAlreadySatisfied = true
        } catch (error) {
          const failure = classifyDatabaseFailure(error, 'validation', migration.id)
          // Only a contract mismatch calls for schema changes. A failed read must not cause
          // non-idempotent ALTER statements to be replayed over an already compatible schema.
          if (failure.code !== 'database_validation_failed') throw failure
        }
        if (
          contractAlreadySatisfied &&
          migration.id === managedFileVersionFoundationMigration.id &&
          migration.checksum === MANAGED_FILE_VERSION_FOUNDATION_CHECKSUM
        ) {
          for (const statement of managedFileVersionFoundationCurrentSchemaAdoptionStatements) {
            await migrationSqlExecutor.execute(transaction, statement)
          }
        }
        if (
          contractAlreadySatisfied &&
          migration.id === literatureFoundationMigration.id &&
          migration.checksum === LITERATURE_FOUNDATION_CHECKSUM
        ) {
          for (const statement of literatureContentBlobBackfillStatements) {
            await migrationSqlExecutor.execute(transaction, statement)
          }
        }
        if (
          contractAlreadySatisfied &&
          migration.id === literatureInboxIntegrityMigration.id &&
          MIGRATION_MANIFEST.some(
            (entry) => entry.id === migration.id && entry.checksum === migration.checksum
          )
        ) {
          await migrationSqlExecutor.execute(transaction, literatureDiscoveryBackfillStatement)
        }
        if (!contractAlreadySatisfied) {
          if (canVerifyAsCurrentSchema && migration.id === projectPreviewStateOwnerFkMigration.id) {
            await migrationSqlExecutor.execute(
              transaction,
              `DELETE FROM "ProjectPreviewState"
             WHERE NOT EXISTS (
               SELECT 1 FROM "Project" WHERE "Project"."id" = "ProjectPreviewState"."projectId"
             )`
            )
          } else {
            for (const statement of migration.statements) {
              await migrationSqlExecutor.execute(transaction, statement)
            }
          }
          await applySqliteMigrationOperations(transactionClient, adapted.operations)
        }
        if (
          migration.id === literatureSearchTextMigration.id &&
          migration.checksum === LITERATURE_SEARCH_TEXT_CHECKSUM
        ) {
          await backfillLiteratureSearchText(transaction)
        }
        if (
          migration.id === literaturePersonalNoteSearchMigration.id &&
          migration.checksum === LITERATURE_PERSONAL_NOTE_SEARCH_CHECKSUM
        ) {
          await backfillLiteraturePersonalNoteSearch(transaction)
        }
        if (
          migration.id === literatureDoiIdentityMigration.id &&
          migration.checksum === LITERATURE_DOI_IDENTITY_CHECKSUM
        ) {
          await backfillLiteratureDoiIdentity(transaction)
        }
        if (
          migration.id === literatureCollectionSearchMigration.id &&
          migration.checksum === LITERATURE_COLLECTION_SEARCH_CHECKSUM
        ) {
          await backfillLiteratureCollectionSearch(transaction)
        }
        if (options.repairVisionEvidenceReference && !contractAlreadySatisfied) {
          // The upstream history created VisionEvidence before this immutable migration. Rebuild it
          // after UploadVersion so SQLite does not retain the temporary rename as its FK target.
          await applySqliteMigrationOperations(
            transactionClient,
            visionEvidenceMigration.operations
          )
        }
        if (options.repairLiteratureManifestReference) {
          const manifestTables = await migrationSqlExecutor.query<Array<{ name: string }>>(
            transactionClient,
            `SELECT "name" FROM "sqlite_schema"
           WHERE "type" = 'table' AND "name" = 'ArtifactLiteratureManifest'`
          )
          if (manifestTables.length > 0) {
            const manifestForeignKeys = await migrationSqlExecutor.query<Array<{ table: string }>>(
              transactionClient,
              `PRAGMA foreign_key_list("ArtifactLiteratureManifest")`
            )
            if (manifestForeignKeys.some((foreignKey) => foreignKey.table !== 'ArtifactVersion')) {
              for (const statement of artifactLiteratureManifestReferenceRepairStatements) {
                await migrationSqlExecutor.execute(transaction, statement)
              }
            }
          }
        }
        try {
          await verifyMigrationTarget(transactionClient)
        } catch (error) {
          throw classifyDatabaseFailure(error, 'validation', migration.id)
        }
        await recordMigration(transactionClient, migration)
      },
      { timeout: MIGRATION_TRANSACTION_TIMEOUT_MS }
    )
  } catch (error) {
    migrationFailure = error
  }

  let restoreFailure: unknown
  try {
    if (foreignKeysWereEnabled) await setForeignKeys(client, true)
  } catch (error) {
    restoreFailure = error
  }

  if (migrationFailure && restoreFailure) {
    throw classifyDatabaseFailure(
      new AggregateError(
        [migrationFailure, restoreFailure],
        `Database migration failed and foreign-key enforcement could not be restored: ${migrationFailure instanceof Error ? migrationFailure.message : String(migrationFailure)}`
      ),
      'migration',
      migration.id
    )
  }
  if (migrationFailure) throw classifyDatabaseFailure(migrationFailure, 'migration', migration.id)
  if (restoreFailure) throw classifyDatabaseFailure(restoreFailure, 'migration', migration.id)
}

const reportDatabaseCompatibility = async (
  client: PrismaClient,
  options: SchemaMigrationOptions
): Promise<void> => {
  let rows: Array<{ sqliteVersion: string }>
  try {
    rows = await client.$queryRaw<Array<{ sqliteVersion: string }>>`
      SELECT sqlite_version() AS "sqliteVersion"
    `
  } catch (error) {
    throw classifyDatabaseFailure(error, 'open')
  }
  const sqliteVersion = rows[0]?.sqliteVersion
  if (!/^\d+\.\d+\.\d+$/.test(sqliteVersion ?? '')) {
    throw new DatabaseMigrationError(
      'database_runtime_unavailable',
      'This installation returned an unsupported SQLite runtime version.',
      false
    )
  }
  try {
    options.onCompatibilityVerified?.({ sqliteVersion })
  } catch {
    // A diagnostic sink failure must not invalidate an already verified database.
  }
}

const migrateApplicationDatabaseWithManifest = async (
  client: PrismaClient,
  manifest: readonly MigrationManifestEntry[],
  options: SchemaMigrationOptions = {}
): Promise<SchemaMigrationResult> => {
  options.onProgress?.({ phase: 'checking' })
  let ledger: LedgerRow[]
  try {
    ledger = await readLedger(client)
  } catch (error) {
    throw classifyDatabaseFailure(error, 'open')
  }
  validateLedger([], manifest)
  const adoptsManagedFileVersionFoundation = manifest.some(
    (migration) =>
      migration.id === managedFileVersionFoundationMigration.id &&
      migration.checksum === MANAGED_FILE_VERSION_FOUNDATION_CHECKSUM
  )
  const from = ledger.at(-1)?.id ?? null
  const latest = manifest.at(-1)!
  const verificationMode = options.verificationMode ?? 'full'
  const verifyDatabase = async (
    db: PrismaClient,
    mode: DatabaseVerificationMode
  ): Promise<void> => {
    try {
      await verifyCurrentApplicationSchema(db, {
        verifyIntegrity: mode === 'full',
        verifyForeignKeyData: mode === 'full'
      })
      if (mode === 'full' && adoptsManagedFileVersionFoundation) {
        await verifyManagedFileVersionDomain(db, { skipForeignKeyCheck: true })
      }
    } catch (error) {
      throw classifyDatabaseFailure(error, 'validation', latest.id)
    }
  }
  const recordMigration: typeof insertLedgerRow = async (transaction, migration) => {
    // A current ledger permits fast reopen. Commit its final row only with a successful full audit.
    if (migration === latest) await verifyDatabase(transaction, 'full')
    await insertLedgerRow(transaction, migration)
  }
  const complete = async (result: SchemaMigrationResult): Promise<SchemaMigrationResult> => {
    if (result.applied.length === 0) await verifyDatabase(client, verificationMode)
    await reportDatabaseCompatibility(client, options)
    await retireDatabaseMigrationBackups(client, manifest, options, {
      throughMigrationId: latest.id,
      includeDeleteAfterSuccess: true
    })
    try {
      options.onCompleted?.(result)
    } catch {
      // A diagnostic sink failure must not invalidate a completed migration.
    }
    return result
  }

  let hadApplicationTablesAtStart: boolean | undefined
  const readHadApplicationTablesAtStart = async (): Promise<boolean> => {
    if (hadApplicationTablesAtStart !== undefined) return hadApplicationTablesAtStart
    try {
      hadApplicationTablesAtStart = await hasApplicationTables(client)
      return hadApplicationTablesAtStart
    } catch (error) {
      throw classifyDatabaseFailure(error, 'open')
    }
  }

  // ponytail: one snapshot per invocation bounds upgrade I/O; add explicit checkpoints only if
  // recovery replay from the batch start is measured to be too slow.
  let migrationBatchBackedUp = false
  const ensureBackupBeforeMigration = async (migration: MigrationManifestEntry): Promise<void> => {
    if (migrationBatchBackedUp || migration.backupOnApply !== 'required') return
    const migrationId = migration.id
    if (!(await readHadApplicationTablesAtStart())) return
    let backup: DatabaseMigrationBackup
    try {
      const databasePath = options.databasePath ?? (await readMainDatabasePath(client))
      if (!databasePath) {
        throw new Error('A database path is required before this migration can create its backup.')
      }
      backup = await createDatabaseMigrationBackup(client, databasePath, migrationId)
    } catch (error) {
      throw classifyDatabaseFailure(error, 'migration', migrationId)
    }
    try {
      options.onBackupReady?.(backup)
    } catch {
      // A diagnostic sink failure must not invalidate a durable database backup.
    }
    await retireDatabaseMigrationBackups(client, manifest, options, {
      throughMigrationId: migrationId,
      includeDeleteAfterSuccess: false
    })
    migrationBatchBackedUp = true
  }

  const applied: string[] = []
  // The personal fork shipped history as 0051 before upstream assigned that number, and
  // intermediate fork releases used 0055 and 0058 before upstream reassigned those numbers.
  // Only bridge an exact, complete released ledger. Keep the derived tables and authoritative
  // Session files intact; the 0059 history migration adopts them after the upstream suffix.
  const legacyHistoryCandidates = [
    {
      migration: jsonlSessionHistory0058Migration,
      expectedThroughId: '0057_project_optimization_prompt'
    },
    {
      migration: legacySessionHistoryMigration,
      expectedThroughId: '0050_literature_translation'
    },
    {
      migration: jsonlSessionHistory0055Migration,
      expectedThroughId: '0054_slurm_job_reliability'
    }
  ] as const
  const legacyHistory = legacyHistoryCandidates
    .map((candidate) => ({
      ...candidate,
      row: ledger.find(({ id }) => id === candidate.migration.id)
    }))
    .find(({ row }) => row !== undefined)
  if (legacyHistory?.row && manifest.some(({ id }) => id === sessionHistoryMigration.id)) {
    const { row, migration, expectedThroughId } = legacyHistory
    const prefix = ledger.slice(0, -1)
    const expectedPrefix = MIGRATION_MANIFEST.filter(({ id }) => id <= expectedThroughId)
    const legacyChecksum = checksumMigrationPayload(
      migration.id,
      migration.statements,
      migration.verifiers,
      migration.operations
    )
    if (
      ledger.at(-1) !== row ||
      prefix.length !== expectedPrefix.length ||
      row.checksum !== legacyChecksum
    ) {
      throw new DatabaseMigrationError(
        'database_history_invalid',
        'The fork database migration history does not match its released history migration.',
        false,
        migration.id
      )
    }
    validateLedger(prefix, expectedPrefix)
    // Also validate against the requested manifest before any mutation or backup retirement.
    validateLedger(prefix, manifest)
    const next = manifest[prefix.length]!
    await runMigrationVerifiers(client, migration.verifiers)
    // Keep the pre-upgrade snapshot: it must retain the exact released fork row and checksum.
    // The frozen row is replaced only inside the first upstream migration's transaction, so a
    // failure there rolls back both the schema work and the legacy ledger row.
    options.onProgress?.({ phase: 'migrating', migrationId: next.id })
    await ensureBackupBeforeMigration(next)
    await applyManifestMigration(client, next, recordMigration, {
      replaceLegacyLedgerRow: { id: row.id, checksum: legacyChecksum }
    })
    applied.push(next.id)
    ledger = await readLedger(client)
  }
  const appliedCount = validateLedger(ledger, manifest)
  if (appliedCount === manifest.length) {
    return complete({ adoptedLegacy: false, applied, from, to: latest.id })
  }

  const hasExistingApplicationTables = await readHadApplicationTablesAtStart()
  const repairsPreviewStateForeignKeyViolations = manifest.some(
    (candidate) =>
      candidate.id === projectPreviewStateOwnerFkMigration.id &&
      candidate.checksum === PROJECT_PREVIEW_STATE_OWNER_FK_CHECKSUM
  )
  const adoptsDatabaseDomainConstraints = manifest.some(
    (candidate) =>
      candidate.id === databaseDomainConstraintsMigration.id &&
      candidate.checksum === DATABASE_DOMAIN_CONSTRAINTS_CHECKSUM
  )
  const adoptsNotificationAttentionMetadata = manifest.some(
    (candidate) =>
      candidate.id === notificationAttentionMetadataMigration.id &&
      candidate.checksum === NOTIFICATION_ATTENTION_METADATA_CHECKSUM
  )
  const adoptsDatabaseJsonConstraints = manifest.some(
    (candidate) =>
      candidate.id === databaseJsonConstraintsMigration.id &&
      candidate.checksum === DATABASE_JSON_CONSTRAINTS_CHECKSUM
  )
  const adoptsVisionEvidence = manifest.some(
    (candidate) =>
      candidate.id === visionEvidenceMigration.id && candidate.checksum === VISION_EVIDENCE_CHECKSUM
  )
  const adoptsComputePasswordAuth = manifest.some(
    (candidate) =>
      candidate.id === computePasswordAuthMigration.id &&
      candidate.checksum === COMPUTE_PASSWORD_AUTH_CHECKSUM
  )
  const adoptsCrossResourceTags = manifest.some(
    (candidate) =>
      candidate.id === crossResourceTagsMigration.id &&
      candidate.checksum === CROSS_RESOURCE_TAGS_CHECKSUM
  )
  const adoptsAgentMemoryProjectScope = manifest.some(
    (candidate) =>
      candidate.id === agentMemoryProjectScopeMigration.id &&
      candidate.checksum === AGENT_MEMORY_PROJECT_SCOPE_CHECKSUM
  )
  const adoptsSessionAuxiliaryTurnUsage = manifest.some(
    (candidate) =>
      candidate.id === sessionAuxiliaryTurnUsageMigration.id &&
      candidate.checksum === SESSION_AUXILIARY_TURN_USAGE_CHECKSUM
  )
  const adoptsComputeJobOperation = manifest.some(
    (candidate) =>
      candidate.id === computeJobOperationMigration.id &&
      candidate.checksum === COMPUTE_JOB_OPERATION_CHECKSUM
  )
  const adoptsComputeJobFileEvidence = manifest.some(
    (candidate) =>
      candidate.id === computeJobFileEvidenceMigration.id &&
      candidate.checksum === COMPUTE_JOB_FILE_EVIDENCE_CHECKSUM
  )
  const adoptsLiteratureFoundation = manifest.some(
    (candidate) =>
      candidate.id === literatureFoundationMigration.id &&
      candidate.checksum === LITERATURE_FOUNDATION_CHECKSUM
  )
  const adoptsComputeJobRemoteCleanup = manifest.some(
    (candidate) =>
      candidate.id === computeJobRemoteCleanupMigration.id &&
      candidate.checksum === COMPUTE_JOB_REMOTE_CLEANUP_CHECKSUM
  )
  const adoptsBackgroundResultDelivery = manifest.some(
    (candidate) =>
      candidate.id === backgroundResultDeliveryMigration.id &&
      candidate.checksum === BACKGROUND_RESULT_DELIVERY_CHECKSUM
  )
  const adoptedLegacy = appliedCount === 0 && hasExistingApplicationTables
  const allowedSuffixChecks = mergeAllowedSuffixChecks(
    manifest.some((entry) => entry.id === imageModelsMigration.id)
      ? IMAGE_MODELS_ALLOWED_SUFFIX_CHECKS
      : {},
    adoptsDatabaseDomainConstraints ? DATABASE_DOMAIN_ALLOWED_SUFFIX_CHECKS : {},
    adoptsNotificationAttentionMetadata ? NOTIFICATION_ATTENTION_ALLOWED_SUFFIX_CHECKS : {},
    adoptsDatabaseJsonConstraints ? DATABASE_JSON_ALLOWED_SUFFIX_CHECKS : {},
    adoptsVisionEvidence ? VISION_EVIDENCE_ALLOWED_SUFFIX_CHECKS : {},
    adoptsComputePasswordAuth ? COMPUTE_PASSWORD_AUTH_ALLOWED_SUFFIX_CHECKS : {},
    adoptsCrossResourceTags ? CROSS_RESOURCE_TAGS_ALLOWED_SUFFIX_CHECKS : {},
    adoptsAgentMemoryProjectScope ? AGENT_MEMORY_PROJECT_SCOPE_ALLOWED_SUFFIX_CHECKS : {},
    adoptsSessionAuxiliaryTurnUsage ? SESSION_AUXILIARY_TURN_USAGE_ALLOWED_SUFFIX_CHECKS : {},
    adoptsComputeJobOperation ? COMPUTE_JOB_OPERATION_ALLOWED_SUFFIX_CHECKS : {},
    manifest.some((entry) => entry.id === classificationUsageMigration.id)
      ? CLASSIFICATION_ALLOWED_SUFFIX_CHECKS
      : {},
    manifest.some((entry) => entry.id === slurmJobReliabilityMigration.id)
      ? SLURM_JOB_RELIABILITY_ALLOWED_SUFFIX_CHECKS
      : {}
  )

  let nextIndex = appliedCount
  if (nextIndex === 0) {
    // These names first shipped with a ledgered migration. Treat a missing ledger as
    // corruption/development data, not a pre-ledger release that can safely replay history.
    const renamedTables = new Set<string>(
      pascalcaseTableNamesMigration.verifiers.flatMap((verifier) =>
        verifier.kind === 'table-exists' ? [verifier.table] : []
      )
    )
    const tables = await client.$queryRaw<Array<{ name: string }>>`
      SELECT name FROM sqlite_schema WHERE type = 'table'
    `
    if (tables.some(({ name }) => renamedTables.has(name))) {
      throw classifyDatabaseFailure(
        new Error('A database with canonical table names requires its migration ledger.'),
        'validation',
        BASELINE_ID
      )
    }
    const baseline = manifest[0]!
    options.onProgress?.({ phase: 'migrating', migrationId: baseline.id })
    await ensureBackupBeforeMigration(baseline)
    await applyBaselineMigration(
      client,
      baseline,
      repairsPreviewStateForeignKeyViolations,
      allowedSuffixChecks,
      adoptsManagedFileVersionFoundation,
      recordMigration,
      {
        // The frozen Literature foundation verifies this released index before its replacement.
        ...(adoptsLiteratureFoundation
          ? { indexNames: ['LiteratureSourceRecord_provider_externalId_key'] }
          : {}),
        ...(adoptsAgentMemoryProjectScope || adoptsBackgroundResultDelivery
          ? {
              tableNames: [
                ...(adoptsAgentMemoryProjectScope ? MEMORY_AUXILIARY_TABLE_NAMES : []),
                ...(adoptsBackgroundResultDelivery ? ['BackgroundResultDelivery'] : [])
              ],
              schemaObjects: MEMORY_AUXILIARY_SCHEMA_OBJECTS.flatMap(({ type, name }) =>
                adoptsAgentMemoryProjectScope && type === 'trigger' ? [{ type, name }] : []
              )
            }
          : {}),
        ...(adoptsComputeJobFileEvidence || adoptsComputeJobRemoteCleanup
          ? {
              columns: {
                ComputeJob: [
                  ...(adoptsComputeJobFileEvidence ? ['producerRunId', 'fileEvidence'] : []),
                  ...(adoptsComputeJobRemoteCleanup ? ['remoteCleanupDisposition'] : [])
                ]
              }
            }
          : {})
      }
    )
    applied.push(baseline.id)
    nextIndex = 1
  }

  for (const migration of manifest.slice(nextIndex)) {
    options.onProgress?.({ phase: 'migrating', migrationId: migration.id })
    await ensureBackupBeforeMigration(migration)
    await applyManifestMigration(client, migration, recordMigration, {
      repairVisionEvidenceReference:
        migration.id === managedFileVersionFoundationMigration.id &&
        migration.checksum === MANAGED_FILE_VERSION_FOUNDATION_CHECKSUM,
      repairLiteratureManifestReference:
        adoptsLiteratureFoundation &&
        migration.id === managedFileVersionFoundationMigration.id &&
        migration.checksum === MANAGED_FILE_VERSION_FOUNDATION_CHECKSUM
    })
    applied.push(migration.id)
  }

  return complete({ adoptedLegacy, applied, from, to: latest.id })
}

const migrateApplicationDatabase = (
  client: PrismaClient,
  options: SchemaMigrationOptions = {}
): Promise<SchemaMigrationResult> =>
  migrateApplicationDatabaseWithManifest(client, MIGRATION_MANIFEST, options)

export {
  BASELINE_CHECKSUM,
  PROJECT_AGENT_CONTEXT_CHECKSUM,
  DATABASE_DOMAIN_CONSTRAINTS_CHECKSUM,
  NOTIFICATION_ATTENTION_METADATA_CHECKSUM,
  DATABASE_JSON_CONSTRAINTS_CHECKSUM,
  MANAGED_FILE_VERSION_FOUNDATION_CHECKSUM,
  VISION_EVIDENCE_CHECKSUM,
  COMPUTE_PASSWORD_AUTH_CHECKSUM,
  TAG_ORDERING_CHECKSUM,
  COMPUTE_JOB_OPERATION_CHECKSUM,
  REVIEW_QUERY_INDEXES_CHECKSUM,
  AGENT_MEMORY_PROJECT_SCOPE_CHECKSUM,
  COMPUTE_JOB_ANALYSIS_CONSTRAINTS_CHECKSUM,
  MEMORY_GLOBAL_CONTENT_UNIQUE_CHECKSUM,
  BACKGROUND_RESULT_DELIVERY_CHECKSUM,
  DatabaseMigrationError,
  checksumMigrationPayload,
  classifyDatabaseFailure,
  migrateApplicationDatabase,
  migrateApplicationDatabaseWithManifest,
  verifyCurrentApplicationSchema,
  MIGRATION_MANIFEST
}
export type {
  DatabaseCompatibility,
  DatabaseMigrationBackup,
  DatabaseMigrationBackupRetirement,
  DatabaseMigrationErrorCode,
  DatabaseVerificationMode,
  MigrationManifestEntry,
  MigrationVerifierDescriptor,
  MigrationVerifiers,
  SchemaMigrationOptions,
  SchemaMigrationProgress,
  SchemaMigrationResult
}
