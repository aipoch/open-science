import {
  PACKAGE_ATTACHMENT_FILE_LIMIT,
  PACKAGE_ATTACHMENT_LIMIT,
  packageAttachmentDraftSchema,
  packageAttachmentReferenceSchema,
  packageIntroductionFormatSchema,
  packageNotePageSchema,
  packageResourceKindSchema,
  packageResourceProblemSchema,
  packageResourceUploadSchema,
  type PackageResourceProblem,
  type PackageResourceUpload,
  type PackageNotePage,
  packageAttachmentSelectionSchema,
  type PackageAttachmentDraft
} from './package-attachment'
import { z } from 'zod'
import { useCaseSourceSchema } from './use-cases'
import { PROJECT_NAME_MAX_LENGTH } from './projects'
import { defineApplicationCommandContract, validationCodec } from './application-command-contract'
import { packageWebOmissionSchema, type PackageWebOmission } from './session-package-web'
import {
  teamCaseUploadMetadataSchema,
  teamCaseUploadedSummarySchema,
  type TeamCaseUploadedSummary
} from './team-cases'

export type SensitiveContentEvidence = {
  location: string
  offset: number
  rule: 'field' | 'assignment' | 'url' | 'token'
  matchLength: number
  label?: string
  leftBoundary: 'start' | 'whitespace' | 'punctuation' | 'letter' | 'number' | 'mark' | 'other'
  rightBoundary: 'end' | 'whitespace' | 'punctuation' | 'letter' | 'number' | 'mark' | 'other'
  context: string
  valueLength?: number
  valueHash: string
  sourceStorageKey?: string
}

const identity = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/)
export const sessionPackageRequestSchema = z
  .object({ projectId: identity, sessionId: identity })
  .strict()
export type SessionPackageRequest = z.infer<typeof sessionPackageRequestSchema>

const checksum = z.string().regex(/^[a-f0-9]{64}$/)
export const PACKAGE_RO_CRATE_METADATA = 'ro-crate-metadata.json'
export const PACKAGE_MAX_FILE_BYTES = 32 * 1024 ** 3
export const PACKAGE_MAX_BYTES = 256 * 1024 ** 3
export const PACKAGE_MIN_IO_BYTES_PER_SECOND = 1024 ** 2
export const PACKAGE_DEFAULT_IO_BYTES_PER_SECOND = 1024 ** 3
export const PACKAGE_MAX_IO_BYTES_PER_SECOND = 1024 ** 3
export const PACKAGE_IO_RATE_OPTIONS = [
  128 * 1024 ** 2,
  256 * 1024 ** 2,
  512 * 1024 ** 2,
  1024 ** 3
] as const
const transferRateSchema = z
  .number()
  .int()
  .min(PACKAGE_MIN_IO_BYTES_PER_SECOND)
  .max(PACKAGE_MAX_IO_BYTES_PER_SECOND)

export const sessionPackageImportRequestSchema = z
  .object({
    projectId: identity.optional(),
    projectName: z.string().trim().min(1).max(PROJECT_NAME_MAX_LENGTH).optional()
  })
  .strict()
  .refine((target) => !(target.projectId && target.projectName), 'Choose one import destination.')
export type SessionPackageImportRequest = z.infer<typeof sessionPackageImportRequestSchema>

// Package limits use binary units; keep both native and renderer size labels explicit.
export const formatPackageBytes = (value: number): string => {
  const unit = value >= 1024 ** 3 ? 'GiB' : value >= 1024 ** 2 ? 'MiB' : value >= 1024 ? 'KiB' : 'B'
  const divisor = { GiB: 1024 ** 3, MiB: 1024 ** 2, KiB: 1024, B: 1 }[unit]
  return `${(value / divisor).toFixed(unit === 'B' ? 0 : 1)} ${unit}`
}

export const packageExcludedFileSchema = z
  .object({
    storageKey: z.string().min(1).max(2048),
    filename: z.string().min(1).max(1000),
    sizeBytes: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    checksum: checksum.optional()
  })
  .strict()
export type PackageExcludedFile = z.infer<typeof packageExcludedFileSchema>
export type PackageSelectableFile = PackageExcludedFile & {
  groupId: string
  source: 'artifact' | 'upload' | 'reproducibility' | 'literature'
  versionNumber: number
  checksum?: string
  requiredForEvidence?: boolean
  dependentFiles: string[]
}

export type PackageFileSelection = {
  excludedStorageKeys: readonly string[]
  excludedAttachmentResourceKeys?: readonly string[]
  includePdfNotes: boolean
  includeResearchFilms?: boolean
}

export type PackageSelectionSummary = {
  packageAttachments?: z.infer<typeof packageAttachmentSelectionSchema>
  webOmissions?: PackageWebOmission[]
  pdfNotesAvailable?: boolean
  researchFilms?: { count: number; sizeBytes: number }
  retainedFiles: Array<PackageExcludedFile & { checksum?: string }>
  metadataBytes: number
}

export const packageContentIdentity = (file: {
  storageKey: string
  sizeBytes: number
  checksum?: string
}): string =>
  file.checksum && /^[a-f0-9]{64}$/.test(file.checksum)
    ? `${file.sizeBytes}:${file.checksum}`
    : `path:${file.storageKey}`

export const packageContentBytes = (
  files: readonly { storageKey: string; sizeBytes: number; checksum?: string }[]
): number =>
  [...new Map(files.map((file) => [packageContentIdentity(file), file.sizeBytes])).values()].reduce(
    (sum, size) => sum + size,
    0
  )

// Weights approximate measured local import time; progress advances only with completed work.
export const PACKAGE_IMPORT_STAGES = {
  'read-archive': [0, 8],
  'verify-archive': [8, 12],
  'prepare-preview': [12, 30],
  'validate-preview': [30, 40],
  'import-files': [40, 60],
  'verify-files': [60, 67],
  'prepare-validation': [67, 85],
  'validate-import': [85, 97],
  publish: [97, 100]
} as const
export type PackageImportStage = keyof typeof PACKAGE_IMPORT_STAGES

export const packageImportPercent = (progress: PackageProgress): number | undefined => {
  if (!progress.importStage) return undefined
  const [start, end] = PACKAGE_IMPORT_STAGES[progress.importStage]
  const fraction =
    progress.stageProgress ??
    (progress.totalBytes && progress.completedBytes !== undefined
      ? progress.completedBytes / progress.totalBytes
      : progress.totalFiles && progress.completedFiles !== undefined
        ? progress.completedFiles / progress.totalFiles
        : 0)
  return Math.min(99, start + (end - start) * Math.max(0, Math.min(1, fraction)))
}

export type PackageProgress = {
  importStage?: PackageImportStage
  stageProgress?: number
  overallPercent?: number
  phase:
    | 'preparing'
    | 'selecting'
    | 'copying'
    | 'validating'
    | 'compressing'
    | 'saving'
    | 'uploading'
    | 'importing'
    | 'choosing-location'
    | 'confirming'
    | 'cleaning'
  completedBytes?: number
  totalBytes?: number
  completedFiles?: number
  totalFiles?: number
  currentFile?: string
}

export type BrowserPackageTransfer = {
  id: string
  filename: string
  state: 'preparing' | 'waiting' | 'receiving' | 'cancelling' | 'cancelled' | 'failed'
  cleanupPending?: boolean
  // Received payload high-water mark for display, not the authenticated/written resume offset.
  completedBytes: number
  totalBytes: number
}

const agentPackageSourcePathSchema = z
  .string()
  .min(1)
  .max(32768)
  .regex(/\.science$/i)
const agentPackageOperationReferenceSchema = z
  .object({
    correlationId: z.uuid(),
    sourcePath: agentPackageSourcePathSchema.optional(),
    destinationPath: agentPackageSourcePathSchema.optional()
  })
  .strict()
export type AgentPackageOperationReference = z.infer<typeof agentPackageOperationReferenceSchema>

const agentPackageFailureSchema = z.enum([
  'destination-conflict',
  'requires-user',
  'content-changed',
  'export-review-expired',
  'export-receipt-unconfirmed',
  'invalid-archive',
  'invalid-member-name',
  'ro-crate-mismatch',
  'source-unavailable',
  'requires-update',
  'import-unconfirmed',
  'fork-waiting-approval',
  'fork-notebook-refused'
])

export const packageFileDigestSchema = z
  .object({ sizeBytes: z.number().int().nonnegative(), checksum })
  .strict()
export type PackageFileDigest = z.infer<typeof packageFileDigestSchema>
const sensitiveExportBindingSchema = z.strictObject({
  destinationPath: agentPackageSourcePathSchema,
  expiresAt: z.number().int().positive(),
  sizeBytes: packageFileDigestSchema.shape.sizeBytes,
  sha256: checksum
})
const sensitiveExportDecision = z.enum(['approved', 'rejected'])
export const sensitiveExportDecisionSchema = sensitiveExportBindingSchema.extend({
  source: z.enum(['user_relay', 'desktop']),
  decision: sensitiveExportDecision
})
export type SensitiveExportDecision = z.infer<typeof sensitiveExportDecisionSchema>
const sensitiveExportReviewSchema = z
  .object({
    expiresAt: z.number().int().positive(),
    destination: z.string().max(32768).optional(),
    fileDigest: packageFileDigestSchema,
    agentDetails: z
      .strictObject({
        fileScope: z.strictObject({
          fileCount: z.number().int().nonnegative(),
          includesSessionHistory: z.literal(true)
        }),
        findings: z
          .array(
            z.strictObject({
              source: z.enum(['session_metadata', 'package_metadata', 'research_file']),
              rule: z.enum(['field', 'assignment', 'url', 'token'])
            })
          )
          .max(20)
      })
      .optional()
  })
  .strict()

export type PackageOperationSnapshot = {
  id: string
  kind: 'export' | 'import' | 'fork'
  packageNotePage?: PackageNotePage
  packageResourceUpload?: PackageResourceUpload
  packageResourceInvalidFormat?: true
  packageResourceProblem?: PackageResourceProblem
  packageAttachmentDuplicate?: string
  htmlDraftId?: string
  htmlDraftBody?: { size: number; content: string }
  packageAttachmentDraft?: PackageAttachmentDraft
  session?: SessionPackageRequest
  sessionTitle?: string
  exportDestination?: 'local' | 'org-case'
  agent?: AgentPackageOperationReference & { failure?: z.infer<typeof agentPackageFailureSchema> }
  importTarget?: SessionPackageImportRequest
  presentationRevision?: number
  importRequestId?: string
  useCaseDownload?: { slug: string; completedBytes: number; totalBytes?: number }
  importFilename?: string
  importPreview?: SessionPackagePreview
  pendingImports?: { id: string; filename: string }[]
  importQueueFull?: boolean
  browserTransfers?: BrowserPackageTransfer[]
  browserReceiptOnly?: boolean
  state: 'running' | 'awaiting-selection' | 'cancelling' | 'succeeded' | 'cancelled' | 'failed'
  progress: PackageProgress
  files?: PackageSelectableFile[]
  summary?: PackageSelectionSummary
  result?: {
    filePath?: string
    fileDigest?: PackageFileDigest
    webOmissions?: PackageWebOmission[]
    uploadedCase?: TeamCaseUploadedSummary
    imported?: SessionPackageRequest
    packageSummary?: SessionPackageSummary
    recovery?: SessionPackageRequest & { operationId: string; outcome: 'committed' | 'unconfirmed' }
  }
  error?: string
  sensitiveContent?: SensitiveContentEvidence[]
  sensitiveExportReview?: z.infer<typeof sensitiveExportReviewSchema>
  sensitiveExportDecision?: SensitiveExportDecision
  cleanupPending?: boolean
  transferBytesPerSecond?: number
  ioBytesPerSecond?: number
  exportBlocked?: boolean
}

export const packageOperationRequestSchema = z
  .discriminatedUnion('action', [
    z.strictObject({
      action: z.literal('inspect-attachment-resource'),
      operationId: identity,
      kind: packageResourceKindSchema,
      pendingId: z.uuid()
    }),
    z.strictObject({
      action: z.literal('inspect-attachment-upload'),
      operationId: identity,
      kind: packageResourceKindSchema.or(z.literal('file')),
      pendingId: z.uuid(),
      matchContentOnly: z.literal(true).optional()
    }),
    z.strictObject({
      action: z.literal('read-attachment-note-page'),
      operationId: identity,
      offset: z.number().int().nonnegative(),
      introductionFormat: z.literal('md').optional(),
      pendingId: z.uuid().optional()
    }),
    z.strictObject({
      action: z.literal('read-legacy-attachment-html'),
      operationId: identity,
      baseRevision: z.number().int().nonnegative()
    }),
    z.strictObject({
      action: z.literal('read-attachment-html-draft'),
      operationId: identity,
      htmlDraftId: z.uuid()
    }),
    z.strictObject({
      action: z.literal('update-attachment-draft'),
      operationId: identity,
      reuseHtmlDraftId: z.uuid().optional(),
      draft: packageAttachmentDraftSchema
    }),
    z.strictObject({
      action: z.literal('delete-attachment'),
      operationId: identity,
      attachmentId: packageAttachmentReferenceSchema.shape.attachmentId,
      baseRevision: packageAttachmentDraftSchema.shape.baseRevision
    }),
    z.strictObject({
      action: z.literal('delete-attachment-folder'),
      operationId: identity,
      categoryId: packageAttachmentDraftSchema.shape.categories.element.shape.id,
      expected: z.strictObject({
        baseRevision: packageAttachmentDraftSchema.shape.baseRevision,
        categories: packageAttachmentDraftSchema.shape.categories,
        files: packageAttachmentDraftSchema.shape.files
      })
    }),
    z.object({ action: z.literal('snapshot') }).strict(),
    z
      .strictObject({
        action: z.literal('lookup-agent-operation'),
        operationId: z.uuid().optional(),
        correlationId: z.uuid().optional()
      })
      .refine(({ operationId, correlationId }) => Boolean(operationId || correlationId)),
    agentPackageOperationReferenceSchema
      .extend({
        action: z.literal('agent-export'),
        session: sessionPackageRequestSchema,
        destinationPath: agentPackageSourcePathSchema
      })
      .strict(),
    z
      .object({
        action: z.literal('agent-import'),
        correlationId: z.uuid(),
        sourcePath: agentPackageSourcePathSchema,
        target: sessionPackageImportRequestSchema
      })
      .strict(),
    z
      .object({
        action: z.literal('agent-fork'),
        correlationId: z.uuid(),
        session: sessionPackageRequestSchema
      })
      .strict(),
    z.object({ action: z.literal('cancel'), operationId: identity }).strict(),
    z
      .object({
        action: z.literal('cancel-browser-transfer'),
        operationId: identity,
        transferId: identity
      })
      .strict(),
    z
      .object({
        action: z.literal('select-project'),
        operationId: identity,
        target: sessionPackageImportRequestSchema.refine(
          (target) => Boolean(target.projectId || target.projectName),
          'Choose an import destination.'
        )
      })
      .strict(),
    z.object({ action: z.literal('confirm-import'), operationId: identity }).strict(),
    z
      .object({ action: z.literal('discard-import'), operationId: identity, requestId: identity })
      .strict(),
    z.object({ action: z.literal('next-import'), operationId: identity }).strict(),
    z.object({ action: z.literal('dismiss-queue-warning'), operationId: identity }).strict(),
    z.object({ action: z.literal('retry-import'), operationId: identity }).strict(),
    z
      .object({ action: z.literal('export-with-sensitive-content'), operationId: identity })
      .strict(),
    sensitiveExportBindingSchema.extend({
      action: z.literal('respond-export-review'),
      operationId: z.uuid(),
      source: z.literal('user_relay'),
      decision: sensitiveExportDecision
    }),
    z.object({ action: z.literal('reveal'), operationId: identity }).strict(),
    z.object({ action: z.literal('retry-cleanup'), operationId: identity }).strict(),
    z
      .object({
        action: z.literal('set-speed'),
        operationId: identity,
        bytesPerSecond: transferRateSchema.nullable()
      })
      .strict(),
    z
      .object({
        action: z.literal('select'),
        operationId: identity,
        excludedStorageKeys: z.array(z.string().max(2048)).max(10000),
        includePdfNotes: z.boolean().optional(),
        includeResearchFilms: z.boolean().optional(),
        destination: z.enum(['local', 'org-case']).optional(),
        orgCase: teamCaseUploadMetadataSchema.optional()
      })
      .strict()
  ])
  .refine(
    (request) =>
      request.action !== 'select' ||
      (request.destination === 'org-case'
        ? request.orgCase !== undefined
        : request.orgCase === undefined),
    'team case metadata is required only for uploads to a team.'
  )
export type PackageOperationRequest = z.infer<typeof packageOperationRequestSchema>

export const packageOriginSchema = z
  .object({
    importId: identity,
    sourceProjectId: identity,
    sourceSessionId: identity,
    importedAt: z.number().int().nonnegative(),
    manifestChecksum: checksum,
    excludedFiles: z.array(packageExcludedFileSchema).max(10000).optional()
  })
  .strict()
export type SessionPackageOrigin = z.infer<typeof packageOriginSchema>

export const packageInventoryEntrySchema = z
  .object({
    path: z
      .string()
      .regex(
        /^(session\.json|records\.json|ro-crate-metadata\.json|README\.md|objects\/[a-f0-9]{64})$/
      ),
    sizeBytes: z.number().int().nonnegative().max(PACKAGE_MAX_FILE_BYTES),
    checksum,
    storageKey: z.string().max(2048).optional(),
    kind: z.enum(['session', 'records', 'file', 'notebook', 'readme', 'metadata'])
  })
  .strict()

const packageFeatureSchema = z.enum([
  'attachment',
  'attachment-resources-v1',
  'attachment-connector-zip-v1',
  'attachment-introduction-html-v1',
  'attachment-introduction-directory-v1',
  'attachment-folders-v1',
  'attachment-capacity-v1',
  'literature',
  'ro-crate',
  'content-dedupe',
  'research-film',
  'scene-video-film',
  'log-evidence',
  'compute-log-evidence',
  'web-evidence-v2',
  'web-restricted-result-v1',
  'web-search-operations-v1'
])

export const sessionPackageManifestSchema = z
  .object({
    format: z.literal('open-science-session'),
    // content-dedupe lets logical inventory entries share one content-addressed object path.
    requiredFeatures: z
      .array(packageFeatureSchema)
      .max(packageFeatureSchema.options.length)
      .optional(),
    schemaVersion: z.literal(1),
    createdAt: z.number().int().nonnegative(),
    source: z
      .object({
        projectId: identity,
        sessionId: identity,
        projectName: z.string().min(1).max(200),
        title: z.string().max(1000)
      })
      .strict(),
    inventory: z.array(packageInventoryEntrySchema).max(10000),
    excludedFiles: z.array(packageExcludedFileSchema).max(10000).default([]),
    omissions: z
      .array(
        z
          .object({
            kind: z.enum(['missing', 'excluded', 'external']),
            description: z.string().max(2000)
          })
          .strict()
      )
      .max(10000)
  })
  .strict()
export type SessionPackageManifest = z.infer<typeof sessionPackageManifestSchema>
export type SessionPackageInventoryEntry = z.infer<typeof packageInventoryEntrySchema>

export const sessionPackagePreviewSchema = z
  .object({
    title: z.string(),
    projectName: z.string(),
    branchCount: z.number().int().nonnegative(),
    messageCount: z.number().int().nonnegative(),
    fileCount: z.number().int().nonnegative(),
    totalBytes: z.number().int().nonnegative(),
    packageAttachments: z
      .strictObject({
        count: z
          .number()
          .int()
          .positive()
          .max(PACKAGE_ATTACHMENT_FILE_LIMIT + 2 * PACKAGE_ATTACHMENT_LIMIT),
        size: z.number().int().nonnegative(),
        hasReadme: z.boolean(),
        introductionFormat: packageIntroductionFormatSchema.optional()
      })
      .optional(),
    omissions: sessionPackageManifestSchema.shape.omissions,
    webOmissions: z.array(packageWebOmissionSchema).max(100).optional()
  })
  .strict()
export type SessionPackagePreview = z.infer<typeof sessionPackagePreviewSchema>

const sessionPackageSummarySchema = sessionPackagePreviewSchema
  .omit({ omissions: true, webOmissions: true })
  .extend({
    omissionCount: z.number().int().nonnegative(),
    externalOmissionCount: z.number().int().nonnegative()
  })
export type SessionPackageSummary = z.infer<typeof sessionPackageSummarySchema>

export const sessionPackageReceiptSchema = packageOriginSchema
  .extend({
    schemaVersion: z.literal(1),
    projectId: identity,
    sessionId: identity,
    nativeLogOrigin: z.literal(true).optional(),
    // Source graph/runtime IDs are opaque (including composite separators); only remapped
    // destination IDs become filesystem identities and must satisfy the path-safe schema.
    identities: z.record(z.string().min(1).max(4096), identity),
    files: z
      .array(
        z
          .object({
            sourceStorageKey: z.string().max(2048),
            localStorageKey: z.string().max(2048),
            sourceChecksum: checksum,
            localChecksum: checksum
          })
          .strict()
      )
      .max(10000)
  })
  .strict()
export type SessionPackageReceipt = z.infer<typeof sessionPackageReceiptSchema>

const exportResultSchema = z
  .object({
    saved: z.boolean(),
    filePath: z.string().optional(),
    uploadedCase: teamCaseUploadedSummarySchema.optional()
  })
  .strict()
export type SessionPackageExportResult = z.infer<typeof exportResultSchema>
export type SessionPackageImportResult = SessionPackageRequest | null
const packageOperationSnapshotSchema: z.ZodType<PackageOperationSnapshot> = z
  .object({
    id: identity,
    kind: z.enum(['export', 'import', 'fork']),
    packageNotePage: packageNotePageSchema.optional(),
    packageResourceUpload: packageResourceUploadSchema.optional(),
    packageResourceInvalidFormat: z.literal(true).optional(),
    packageResourceProblem: packageResourceProblemSchema.optional(),
    packageAttachmentDuplicate: z.string().min(1).max(512).optional(),
    htmlDraftId: z.uuid().optional(),
    htmlDraftBody: z
      .strictObject({ size: z.number().int().nonnegative(), content: z.string() })
      .optional(),
    packageAttachmentDraft: packageAttachmentDraftSchema.optional(),
    session: sessionPackageRequestSchema.optional(),
    sessionTitle: z.string().max(1000).optional(),
    exportDestination: z.enum(['local', 'org-case']).optional(),
    agent: agentPackageOperationReferenceSchema
      .extend({ failure: agentPackageFailureSchema.optional() })
      .optional(),
    importTarget: sessionPackageImportRequestSchema.optional(),
    presentationRevision: z.number().int().nonnegative().optional(),
    importRequestId: identity.optional(),
    useCaseDownload: z
      .object({
        slug: useCaseSourceSchema.shape.useCase,
        completedBytes: z.number().int().nonnegative(),
        totalBytes: z.number().int().positive().optional()
      })
      .strict()
      .optional(),
    importFilename: z.string().optional(),
    importPreview: sessionPackagePreviewSchema.optional(),
    pendingImports: z
      .array(z.object({ id: identity, filename: z.string() }).strict())
      .max(16)
      .optional(),
    importQueueFull: z.boolean().optional(),
    browserReceiptOnly: z.boolean().optional(),
    browserTransfers: z
      .array(
        z
          .object({
            id: identity,
            filename: z.string(),
            state: z.enum([
              'preparing',
              'waiting',
              'receiving',
              'cancelling',
              'cancelled',
              'failed'
            ]),
            cleanupPending: z.boolean().optional(),
            completedBytes: z.number().int().nonnegative(),
            totalBytes: z.number().int().positive()
          })
          .strict()
      )
      .max(16)
      .optional(),
    state: z.enum([
      'running',
      'awaiting-selection',
      'cancelling',
      'succeeded',
      'cancelled',
      'failed'
    ]),
    progress: z
      .object({
        phase: z.enum([
          'preparing',
          'selecting',
          'copying',
          'validating',
          'compressing',
          'saving',
          'uploading',
          'importing',
          'choosing-location',
          'confirming',
          'cleaning'
        ]),
        importStage: z
          .enum(Object.keys(PACKAGE_IMPORT_STAGES) as [PackageImportStage, ...PackageImportStage[]])
          .optional(),
        stageProgress: z.number().min(0).max(1).optional(),
        overallPercent: z.number().min(0).max(100).optional(),
        completedBytes: z.number().nonnegative().optional(),
        totalBytes: z.number().nonnegative().optional(),
        completedFiles: z.number().int().nonnegative().optional(),
        totalFiles: z.number().int().nonnegative().optional(),
        currentFile: z.string().optional()
      })
      .strict(),
    files: z
      .array(
        packageExcludedFileSchema.extend({
          checksum: checksum.optional(),
          groupId: z.string(),
          source: z.enum(['artifact', 'upload', 'reproducibility', 'literature']),
          versionNumber: z.number().int().positive(),
          requiredForEvidence: z.boolean().optional(),
          dependentFiles: z.array(z.string())
        })
      )
      .max(10000)
      .optional(),
    summary: z
      .object({
        packageAttachments: packageAttachmentSelectionSchema.optional(),
        webOmissions: z.array(packageWebOmissionSchema).max(100).optional(),
        retainedFiles: z
          .array(packageExcludedFileSchema.extend({ checksum: checksum.optional() }))
          .max(10000),
        metadataBytes: z.number().nonnegative(),
        pdfNotesAvailable: z.boolean().optional(),
        researchFilms: z
          .object({
            count: z.number().int().positive().max(1000),
            sizeBytes: z.number().int().nonnegative().max(PACKAGE_MAX_BYTES)
          })
          .strict()
          .optional()
      })
      .strict()
      .optional(),
    result: z
      .object({
        filePath: z.string().optional(),
        fileDigest: packageFileDigestSchema.optional(),
        webOmissions: z.array(packageWebOmissionSchema).max(100).optional(),
        uploadedCase: teamCaseUploadedSummarySchema.optional(),
        imported: sessionPackageRequestSchema.optional(),
        packageSummary: sessionPackageSummarySchema.optional(),
        recovery: sessionPackageRequestSchema
          .extend({ operationId: identity, outcome: z.enum(['committed', 'unconfirmed']) })
          .optional()
      })
      .strict()
      .optional(),
    error: z.string().optional(),
    sensitiveExportReview: sensitiveExportReviewSchema.optional(),
    sensitiveExportDecision: sensitiveExportDecisionSchema.optional(),
    sensitiveContent: z
      .array(
        z
          .object({
            location: z.string().max(1200),
            offset: z.number().int().nonnegative(),
            rule: z.enum(['field', 'assignment', 'url', 'token']),
            matchLength: z.number().int().positive().max(10000),
            label: z.string().max(200).optional(),
            leftBoundary: z.enum([
              'start',
              'whitespace',
              'punctuation',
              'letter',
              'number',
              'mark',
              'other'
            ]),
            rightBoundary: z.enum([
              'end',
              'whitespace',
              'punctuation',
              'letter',
              'number',
              'mark',
              'other'
            ]),
            context: z.string().max(1200),
            valueLength: z.number().int().nonnegative().max(10000).optional(),
            valueHash: z.string().regex(/^[a-f0-9]{64}$/),
            sourceStorageKey: z.string().max(2048).optional()
          })
          .strict()
      )
      .max(20)
      .optional(),
    cleanupPending: z.boolean().optional(),
    transferBytesPerSecond: transferRateSchema.optional(),
    ioBytesPerSecond: z.number().nonnegative().optional(),
    exportBlocked: z.boolean().optional()
  })
  .strict()
export const sessionPackageCommandContracts = {
  fork: defineApplicationCommandContract(
    validationCodec(z.tuple([sessionPackageRequestSchema])),
    validationCodec(sessionPackageRequestSchema.nullable())
  ),
  operation: defineApplicationCommandContract(
    validationCodec(z.tuple([packageOperationRequestSchema])),
    validationCodec(packageOperationSnapshotSchema.nullable())
  ),
  export: defineApplicationCommandContract(
    validationCodec(
      z.tuple([
        sessionPackageRequestSchema,
        // Headless callers (CLI / local Web RPC) name the destination explicitly; desktop
        // renderers omit it and keep the native save dialog.
        z
          .string()
          .min(1)
          .max(32768)
          .regex(/\.science$/i)
          .optional()
      ])
    ),
    validationCodec(exportResultSchema)
  ),
  import: defineApplicationCommandContract(
    validationCodec(
      z
        .tuple([
          sessionPackageImportRequestSchema.optional(),
          z
            .union([
              z
                .string()
                .min(1)
                .max(32768)
                .regex(/\.science$/i),
              useCaseSourceSchema
            ])
            .optional(),
          z
            .object({
              nonInteractive: z.literal(true).optional(),
              stagedUpload: z.literal(true).optional()
            })
            .strict()
            .optional()
        ])
        .refine(
          ([target, sourcePath, options]) =>
            !sourcePath || !target?.projectName || options?.nonInteractive === true,
          'Dropped packages require an existing Project or destination selection.'
        )
    ),
    validationCodec(sessionPackageRequestSchema.nullable())
  )
}

export const packageOperationActive = (operation: PackageOperationSnapshot | null): boolean =>
  operation !== null && ['running', 'awaiting-selection', 'cancelling'].includes(operation.state)
