import type { LiteratureItemView } from '@aipoch/literature-library/contracts'
import { z } from 'zod'

const sourceKeySchema = z.string().min(1).max(4096)

export const literatureOverviewRequestSchema = z
  .object({
    mode: z.enum(['read', 'generate']).optional(),
    includeShared: z.boolean().optional(),
    itemId: z.string().trim().min(1).max(256),
    expectedSourceKey: sourceKeySchema,
    language: z.string().trim().min(1).max(64)
  })
  .strict()

// Null is the model's indication that a field is not reported; schema validity is not factual verification.
export const literatureOverviewSectionsSchema = z
  .object({
    question: z.string().trim().min(1).max(2400).nullable(),
    population: z.string().trim().min(1).max(2400).nullable(),
    methods: z.string().trim().min(1).max(2400).nullable(),
    results: z.string().trim().min(1).max(2400).nullable(),
    limitations: z.string().trim().min(1).max(2400).nullable()
  })
  .strict()

const overviewQuoteSchema = z.string().trim().min(12).max(240)

export const literatureOverviewMindMapEvidenceSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('abstract'), quote: overviewQuoteSchema }).strict(),
  z
    .object({
      kind: z.literal('passage'),
      quote: overviewQuoteSchema,
      pageStart: z.number().int().min(1),
      pageEnd: z.number().int().min(1)
    })
    .strict()
    .refine((evidence) => evidence.pageEnd >= evidence.pageStart)
])

export const literatureOverviewMindMapNodeSchema = z
  .object({
    label: z.string().trim().min(1).max(48),
    detail: z.string().trim().min(1).max(360),
    evidence: literatureOverviewMindMapEvidenceSchema
  })
  .strict()

export const literatureOverviewMindMapSchema = z
  .object({
    question: z.array(literatureOverviewMindMapNodeSchema).max(2),
    population: z.array(literatureOverviewMindMapNodeSchema).max(2),
    methods: z.array(literatureOverviewMindMapNodeSchema).max(2),
    results: z.array(literatureOverviewMindMapNodeSchema).max(2),
    limitations: z.array(literatureOverviewMindMapNodeSchema).max(2)
  })
  .strict()

export type LiteratureOverviewMindMap = z.infer<typeof literatureOverviewMindMapSchema>
export type LiteratureOverviewMindMapNode = z.infer<typeof literatureOverviewMindMapNodeSchema>

export const literatureOverviewReadySchema = z
  .object({
    sourceKey: sourceKeySchema,
    coverage: z.enum(['abstract', 'full-text', 'passages']),
    attachmentVersionId: z.string().optional(),
    model: z.string().min(1),
    sections: literatureOverviewSectionsSchema,
    mindMap: literatureOverviewMindMapSchema.optional()
  })
  .strict()

export const sharedLiteratureOverviewSchema = literatureOverviewReadySchema.extend({
  sharedLanguage: literatureOverviewRequestSchema.shape.language,
  coverage: literatureOverviewReadySchema.shape.coverage.optional(),
  model: literatureOverviewReadySchema.shape.model.optional(),
  sharedSections: z
    .array(z.strictObject({ label: z.string().optional(), text: z.string().min(1) }))
    .optional()
})

export const literatureOverviewIssueSchema = z
  .object({
    sourceKey: sourceKeySchema,
    issue: z.enum([
      'busy',
      'source-changed',
      'source-unavailable',
      'input-too-large',
      'not-generated'
    ])
  })
  .strict()

export const literatureOverviewResultSchema = z.union([
  literatureOverviewReadySchema,
  sharedLiteratureOverviewSchema,
  literatureOverviewIssueSchema
])

export type SharedLiteratureOverview = z.infer<typeof sharedLiteratureOverviewSchema>
export type LiteratureOverview =
  z.infer<typeof literatureOverviewReadySchema> | SharedLiteratureOverview
export type LiteratureOverviewIssue = z.infer<typeof literatureOverviewIssueSchema>['issue']

export type LiteratureOverviewRequest = z.infer<typeof literatureOverviewRequestSchema>
export type LiteratureOverviewResult = z.infer<typeof literatureOverviewResultSchema>

/** The same current document and freshness rule is used by the UI and command owner.
 * Availability is only a hint; the reader still authorizes and verifies the immutable bytes.
 */
export function literatureOverviewSource(
  item: Pick<
    LiteratureItemView,
    'id' | 'metadataRevision' | 'attachments' | 'deletedAt' | 'mergedIntoItemId'
  >
): {
  key: string
  active: boolean
  document?: {
    attachmentId: string
    attachmentVersionId: string
    filename: string
    sizeBytes: number
    checksum: string
  }
} {
  const active = item.deletedAt === undefined && !item.mergedIntoItemId
  const selected = [...item.attachments]
    .filter((attachment) => attachment.kind === 'fullText')
    .sort((a, b) => a.sortOrder - b.sortOrder || a.id.localeCompare(b.id))
    .map((attachment) => ({
      attachment,
      version: [...attachment.versions].sort((a, b) => b.versionNumber - a.versionNumber)[0]
    }))
    .find(({ version }) => version?.contentType === 'application/pdf')
  const document = selected?.version
    ? {
        attachmentId: selected.attachment.id,
        attachmentVersionId: selected.version.id,
        filename: selected.version.filename,
        sizeBytes: selected.version.sizeBytes,
        checksum: selected.version.checksum
      }
    : undefined
  // An optimistic concurrency token, not an access grant. Exclude unrelated attachments,
  // verification timestamps, display names and availability hints from evidence identity.
  return {
    active,
    key: JSON.stringify([
      item.id,
      item.metadataRevision,
      active,
      document
        ? [
            document.attachmentId,
            document.attachmentVersionId,
            document.checksum,
            document.sizeBytes
          ]
        : null
    ]),
    document
  }
}
