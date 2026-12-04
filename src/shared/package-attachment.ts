import { z } from 'zod'
import { MAX_UPLOAD_FILE_BYTES } from './uploads'

export const PACKAGE_NOTE_PAGE_BYTES = 64 * 1024
export const PACKAGE_NOTE_INLINE_BYTES = 512 * 1024
export const packageNotePageSchema = z
  .strictObject({
    offset: z.number().int().nonnegative(),
    end: z.number().int().positive(),
    text: z.string()
  })
  .refine((page) => page.end > page.offset)
export type PackageNotePage = z.infer<typeof packageNotePageSchema>
export const PACKAGE_ATTACHMENT_LIMIT = 50
export const packageResourceKindSchema = z.enum(['skill', 'connector', 'specialist'])
export const packageResourceSchema = z.strictObject({
  kind: packageResourceKindSchema,
  id: z.string().min(1).max(512),
  name: z.string().min(1).max(512)
})
export type PackageResource = z.infer<typeof packageResourceSchema>
export type PackageResourceKind = PackageResource['kind']
const packageResourceCandidateSchema = packageResourceSchema.extend({
  referenceOnly: z.literal(true).optional(),
  archiveFormat: z.enum(['ZIP', 'JSON']).optional()
})
export type PackageResourceCandidate = z.infer<typeof packageResourceCandidateSchema>
export const packageResourceKey = (resource: Pick<PackageResource, 'kind' | 'id'>): string =>
  `${resource.kind}:${resource.id}`
export const isLocalPackageResourceId = (id: string): boolean => /^local-[0-9a-f-]{36}$/i.test(id)
export const packageResourceUploadSchema = packageResourceSchema
  .extend({
    pendingId: z.uuid(),
    size: z.number().int().nonnegative().max(MAX_UPLOAD_FILE_BYTES),
    sha256: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .optional(),
    contentSha256: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .optional(),
    fileName: z.string().min(1).optional()
  })
  .refine(({ id, pendingId }) => id === `local-${pendingId}`)
export type PackageResourceUpload = z.infer<typeof packageResourceUploadSchema>
export const packageResourceProblemSchema = z.strictObject({
  code: z.enum([
    'RESOURCE_FORMAT_INVALID',
    'RESOURCE_TYPE_UNSUPPORTED',
    'RESOURCE_TOO_LARGE',
    'ZIP_UNREADABLE',
    'SKILL_NOT_FOUND',
    'SKILL_NAME_MISSING',
    'CONNECTOR_JSON_INVALID',
    'CONNECTOR_CONFIG_INVALID',
    'SPECIALIST_PACKAGE_INCOMPLETE'
  ]),
  technicalInfo: z.string().max(2048)
})
export type PackageResourceProblem = z.infer<typeof packageResourceProblemSchema>
export const packageAttachmentKey = (name: string): string => name.normalize('NFC').toLowerCase()
const forbidden = /[<>:"/\\|?*\u0000-\u001f\u007f-\u009f]/gu // eslint-disable-line no-control-regex
const device = /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i
const utf8 = new TextEncoder()
const prefixWithin = (text: string, max: number): string => {
  let used = 0
  let result = ''
  for (const character of text) {
    used += utf8.encode(character).length
    if (used > max) break
    result += character
  }
  return result
}
export function safePackageAttachmentName(original: string): string {
  let name =
    original
      .normalize('NFC')
      .replace(forbidden, '_')
      .replace(/[. ]+$/, '')
      .replace(/^\./, '_') || '_'
  if (device.test(name)) name = '_' + name
  if (utf8.encode(name).length > 255) {
    const dot = name.lastIndexOf('.')
    const extension = dot > 0 ? prefixWithin(name.slice(dot), 251) : ''
    name =
      prefixWithin(dot > 0 ? name.slice(0, dot) : name, 255 - utf8.encode(extension).length) +
      extension
  }
  return name.replace(/[. ]+$/, '') || '_'
}
export const isPackageAttachmentName = (name: string): boolean =>
  safePackageAttachmentName(name) === name.normalize('NFC') &&
  packageAttachmentKey(name) !== 'attachment.json' &&
  (packageAttachmentKey(name) !== 'attachment.md' || name === 'attachment.md')

const categoryId = z.string().regex(/^cat_[a-zA-Z0-9-]+$/)
const category = z.object({
  id: categoryId,
  name: z.string().refine(
    (name) =>
      name === name.trim() &&
      [...name].length > 0 &&
      [...name].length <= 64 &&
      // eslint-disable-next-line no-control-regex
      !/[\u0000-\u001f\u007f-\u009f]/u.test(name)
  ),
  createdAt: z.string().datetime({ offset: true })
})
const file = z.object({
  id: z.string().regex(/^att_[a-zA-Z0-9-]+$/),
  name: z.string().refine(isPackageAttachmentName),
  originalName: z.string().min(1),
  categoryId: categoryId.nullable(),
  size: z.number().int().nonnegative().max(MAX_UPLOAD_FILE_BYTES),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  mimeType: z.string().min(1),
  resource: packageResourceSchema.optional(),
  resourceContentSha256: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
  wholeSpecialistPackage: z.literal(true).optional(),
  addedAt: z.string().datetime({ offset: true }),
  updatedAt: z.string().datetime({ offset: true }).optional()
})
export const packageAttachmentIndexSchema = z
  .object({
    schemaVersion: z.literal(1),
    projectId: z.string().min(1),
    sessionId: z.string().min(1),
    revision: z.number().int().positive(),
    categories: z.array(category).max(50),
    files: z.array(file).max(2 * PACKAGE_ATTACHMENT_LIMIT),
    resourceReferences: z.array(packageResourceSchema).max(PACKAGE_ATTACHMENT_LIMIT).optional()
  })
  .refine((index) => {
    const ids = new Set(index.categories.map((c) => c.id))
    const resourceKeys = [
      ...(index.resourceReferences ?? []).map(packageResourceKey),
      ...index.files.flatMap(({ resource }) => (resource ? [packageResourceKey(resource)] : []))
    ]
    const resourceFiles = index.files.filter((file) => file.resource).length
    return (
      new Set(resourceKeys).size === resourceKeys.length &&
      resourceFiles <= PACKAGE_ATTACHMENT_LIMIT &&
      index.files.length - resourceFiles <= PACKAGE_ATTACHMENT_LIMIT &&
      ids.size === index.categories.length &&
      new Set(index.categories.map((c) => packageAttachmentKey(c.name))).size ===
        index.categories.length &&
      new Set(index.files.map((f) => f.id)).size === index.files.length &&
      new Set(index.files.map((f) => packageAttachmentKey(f.name))).size === index.files.length &&
      index.files.every(
        (f) =>
          (!f.wholeSpecialistPackage || f.resource?.kind === 'specialist') &&
          (!f.resource || (f.categoryId === null && f.name !== 'attachment.md')) &&
          (f.categoryId === null || (f.name !== 'attachment.md' && ids.has(f.categoryId)))
      )
    )
  })
export type PackageAttachmentIndex = z.infer<typeof packageAttachmentIndexSchema>
export const hasPackageResources = (index: PackageAttachmentIndex): boolean =>
  Boolean(index.resourceReferences?.length || index.files.some((file) => file.resource))

// A file with both identifiers is an explicitly confirmed replacement.
export const packageAttachmentDraftSchema = z.strictObject({
  baseRevision: z.number().int().nonnegative(),
  categories: z.array(z.strictObject({ id: categoryId, name: category.shape.name })).max(50),
  files: z
    .array(
      z
        .strictObject({
          id: file.shape.id.optional(),
          pendingId: z.uuid().optional(),
          categoryId: categoryId.nullable(),
          deleted: z.boolean().optional(),
          originalName: z.string().min(1),
          size: file.shape.size
        })
        .refine((f) => !!(f.id || f.pendingId))
    )
    .max(3 * PACKAGE_ATTACHMENT_LIMIT),
  markdownPages: z.array(packageNotePageSchema).optional(),
  uploadedMarkdown: z.string().optional(),
  markdown: z.string().optional(),
  excludedResourceKeys: z
    .array(z.string().max(530))
    .max(5 * PACKAGE_ATTACHMENT_LIMIT)
    .optional(),
  resourceUploads: z
    .array(packageResourceUploadSchema)
    .max(PACKAGE_ATTACHMENT_LIMIT)
    .refine((uploads) => new Set(uploads.map(({ pendingId }) => pendingId)).size === uploads.length)
    .optional()
})
export type PackageAttachmentDraft = z.infer<typeof packageAttachmentDraftSchema>
export const packageAttachmentSelectionSchema = z.strictObject({
  index: packageAttachmentIndexSchema.nullable(),
  readOnly: z.boolean(),
  markdown: z.string().optional(),
  resources: z
    .array(packageResourceCandidateSchema)
    .max(2 * PACKAGE_ATTACHMENT_LIMIT)
    .optional()
})

export const packageAttachmentProjectSchema = z.strictObject({
  projectId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/)
})
export const packageAttachmentReferenceSchema = packageAttachmentProjectSchema.extend({
  sessionId: packageAttachmentProjectSchema.shape.projectId,
  attachmentId: file.shape.id
})
export const packageAttachmentReadSchema = packageAttachmentReferenceSchema.extend({
  expectedSha256: file.shape.sha256.optional(),
  encoding: z.enum(['utf8', 'base64']).optional(),
  offset: z.number().int().nonnegative().optional(),
  maxBytes: z.number().int().positive().optional()
})
export const packageAttachmentPreviewPath = (id: string, sha256: string): string =>
  `${id}:${sha256}`
export function parsePackageAttachmentPreviewPath(path: string): {
  attachmentId: string
  expectedSha256?: string
} {
  const [attachmentId, expectedSha256] = path.split(':', 2)
  return { attachmentId, ...(expectedSha256 ? { expectedSha256 } : {}) }
}
export const packageAttachmentStageSchema = packageAttachmentReferenceSchema.extend({
  targetSessionId: packageAttachmentProjectSchema.shape.projectId
})
export type PackageAttachmentReference = z.infer<typeof packageAttachmentReferenceSchema>
export type PackageAttachmentGroup = {
  index: PackageAttachmentIndex
  title: string
  readOnly: boolean
}
export interface PackageAttachmentApi {
  list(request: z.infer<typeof packageAttachmentProjectSchema>): Promise<PackageAttachmentGroup[]>
  read(
    request: z.infer<typeof packageAttachmentReadSchema>
  ): Promise<import('./artifacts').ArtifactPreviewResult>
  delete(request: PackageAttachmentReference): Promise<void>
  stageForChat(
    request: z.infer<typeof packageAttachmentStageSchema>
  ): Promise<import('./uploads').UploadedAttachment>
}
export type PackageAttachmentDropResult = {
  files: { root: number; relative: string }[]
  skipped: number
}
