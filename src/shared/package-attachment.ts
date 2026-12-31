import {
  validIntroductionAssets,
  validIntroductionPath,
  introductionAssetMime
} from './introduction-assets'
import { z } from 'zod'
import { MAX_UPLOAD_FILE_BYTES, uploadedAttachmentSchema } from './uploads'
import { defineApplicationCommandContract } from './application-command-contract'

export const PACKAGE_NOTE_FILENAME = 'introduction.md'
export const PACKAGE_HTML_INTRODUCTION_FILENAME = 'introduction.html'
export const PACKAGE_INTRODUCTION_HTML_MAX_BYTES = 8 * 1024 * 1024
export const packageIntroductionFormatSchema = z.enum(['md', 'html'])
export type PackageIntroductionFormat = z.infer<typeof packageIntroductionFormatSchema>
export const packageIntroductionFilename = (format: PackageIntroductionFormat): string =>
  format === 'html' ? PACKAGE_HTML_INTRODUCTION_FILENAME : PACKAGE_NOTE_FILENAME
export const PACKAGE_NOTE_PAGE_BYTES = 64 * 1024
export const PACKAGE_NOTE_INLINE_BYTES = 512 * 1024
const packageNoteSourceSchema = z.strictObject({
  id: z
    .string()
    .regex(/^att_[a-zA-Z0-9-]+$/)
    .or(z.uuid()),
  sha256: z.string().regex(/^[a-f0-9]{64}$/)
})
export const packageNotePageSchema = z
  .strictObject({
    offset: z.number().int().nonnegative(),
    end: z.number().int().nonnegative(),
    text: z.string(),
    source: packageNoteSourceSchema.optional()
  })
  .refine((page) => page.end > page.offset || (page.end === 0 && page.offset === 0 && !page.text))
export type PackageNotePage = z.infer<typeof packageNotePageSchema>
export const PACKAGE_ATTACHMENT_LIMIT = 50
export const PACKAGE_ATTACHMENT_FILE_LIMIT = 1000
// Keep room for older archives containing a second copy of the introduction.
export const PACKAGE_MAX_ENTRIES =
  10005 + PACKAGE_ATTACHMENT_LIMIT + PACKAGE_ATTACHMENT_FILE_LIMIT + 2
// Every new attachment export includes manifest, session, records, README, RO-Crate and
// attachment.json. The writer checks the actual deduplicated inventory once it is known.
export const PACKAGE_MAX_ATTACHMENT_ENTRIES = PACKAGE_MAX_ENTRIES - 6
const LEGACY_PACKAGE_ATTACHMENT_FILE_LIMIT = 50
export const PACKAGE_ATTACHMENT_CATEGORY_LIMIT = 50
export const PACKAGE_ATTACHMENT_FOLDER_LEVELS = 4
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
export const isPackageIntroductionFilename = (name: string): boolean => {
  const key = packageAttachmentKey(name)
  return key === PACKAGE_NOTE_FILENAME || key === PACKAGE_HTML_INTRODUCTION_FILENAME
}
const forbidden = /[<>:"/\\|?*\u0000-\u001f\u007f-\u009f]/gu // eslint-disable-line no-control-regex
const device = /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i
const utf8 = new TextEncoder()
export const utf8Prefix = (text: string, maxBytes: number): string => {
  if (maxBytes <= 0) return ''
  if (text.length * 3 <= maxBytes) return text
  const { read } = utf8.encodeInto(text, new Uint8Array(maxBytes))
  return text.slice(0, read)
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
    const extension = dot > 0 ? utf8Prefix(name.slice(dot), 251) : ''
    name =
      utf8Prefix(dot > 0 ? name.slice(0, dot) : name, 255 - utf8.encode(extension).length) +
      extension
  }
  return name.replace(/[. ]+$/, '') || '_'
}
// Older indexes could contain a file named introduction.html as a regular attachment.
export const isArchivedPackageAttachmentName = (name: string): boolean =>
  safePackageAttachmentName(name) === name &&
  packageAttachmentKey(name) !== 'attachment.json' &&
  (packageAttachmentKey(name) !== PACKAGE_NOTE_FILENAME || name === PACKAGE_NOTE_FILENAME)

export const isPackageAttachmentName = (name: string): boolean =>
  isArchivedPackageAttachmentName(name) &&
  (!isPackageIntroductionFilename(name) || name === packageAttachmentKey(name))

const categoryId = z.string().regex(/^cat_[a-zA-Z0-9-]+$/)
const categoryName = z.string().refine(
  (name) =>
    name === name.trim() &&
    [...name].length > 0 &&
    [...name].length <= 64 &&
    // eslint-disable-next-line no-control-regex
    !/[\u0000-\u001f\u007f-\u009f]/u.test(name)
)
export const normalizePackageAttachmentCategoryName = (value: string): string | undefined => {
  const result = categoryName.safeParse(value.trim())
  return result.success ? result.data : undefined
}
const draftCategory = z.strictObject({
  id: categoryId,
  name: categoryName,
  parentId: categoryId.optional()
})
export type PackageAttachmentCategory = z.infer<typeof draftCategory>
const category = z.object({
  ...draftCategory.shape,
  createdAt: z.string().datetime({ offset: true })
})

export function packageAttachmentCategoryPath(
  categories: readonly PackageAttachmentCategory[],
  id: string | null | undefined
): PackageAttachmentCategory[] {
  const path: PackageAttachmentCategory[] = []
  for (let current = id; current && path.length < PACKAGE_ATTACHMENT_FOLDER_LEVELS;) {
    const folder = categories.find((category) => category.id === current)
    if (!folder) break
    path.unshift(folder)
    current = folder.parentId
  }
  return path
}

const validAttachmentCategories = (categories: readonly PackageAttachmentCategory[]): boolean =>
  new Set(categories.map(({ id }) => id)).size === categories.length &&
  new Set(
    categories.map(({ name, parentId }) => JSON.stringify([parentId, packageAttachmentKey(name)]))
  ).size === categories.length &&
  categories.every(({ id }) => !packageAttachmentCategoryPath(categories, id)[0]?.parentId)

const file = z.object({
  id: z.string().regex(/^att_[a-zA-Z0-9-]+$/),
  name: z.string().refine(isArchivedPackageAttachmentName),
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
    introductionFormat: packageIntroductionFormatSchema.optional(),
    categories: z
      .array(category)
      .max(PACKAGE_ATTACHMENT_CATEGORY_LIMIT)
      .refine(validAttachmentCategories),
    files: z.array(file).max(PACKAGE_ATTACHMENT_FILE_LIMIT + PACKAGE_ATTACHMENT_LIMIT),
    resourceReferences: z.array(packageResourceSchema).max(PACKAGE_ATTACHMENT_LIMIT).optional()
  })
  .refine((index) => {
    const ids = new Set(index.categories.map((c) => c.id))
    const resourceKeys = [
      ...(index.resourceReferences ?? []).map(packageResourceKey),
      ...index.files.flatMap(({ resource }) => (resource ? [packageResourceKey(resource)] : []))
    ]
    const resourceFiles = index.files.filter((file) => file.resource).length
    const selectedName = packageIntroductionFilename(index.introductionFormat ?? 'md')
    return (
      new Set(resourceKeys).size === resourceKeys.length &&
      resourceFiles <= PACKAGE_ATTACHMENT_LIMIT &&
      index.files.length - resourceFiles <= PACKAGE_ATTACHMENT_FILE_LIMIT &&
      new Set(index.files.map((f) => f.id)).size === index.files.length &&
      new Set(index.files.map((f) => packageAttachmentKey(f.name))).size === index.files.length &&
      index.files.every((f) => {
        if (packageAttachmentKey(f.name) === selectedName && f.name !== selectedName) return false
        const introduction = f.name === selectedName || f.name === PACKAGE_NOTE_FILENAME
        return (
          (!f.wholeSpecialistPackage || f.resource?.kind === 'specialist') &&
          (!f.resource || (f.categoryId === null && !introduction)) &&
          (f.categoryId === null || (!introduction && ids.has(f.categoryId)))
        )
      })
    )
  })
export type PackageAttachmentIndex = z.infer<typeof packageAttachmentIndexSchema>
export const getPackageIntroductionFormat = (
  index: PackageAttachmentIndex | null | undefined
): PackageIntroductionFormat => index?.introductionFormat ?? 'md'

export function getPackageIntroduction(
  index: PackageAttachmentIndex | null | undefined
): PackageAttachmentIndex['files'][number] | undefined {
  const name = packageIntroductionFilename(getPackageIntroductionFormat(index))
  return index?.files.find((file) => file.name === name)
}

export function filterInactivePackageIntroduction(
  index: PackageAttachmentIndex
): PackageAttachmentIndex {
  const selectedName = packageIntroductionFilename(getPackageIntroductionFormat(index))
  const files = index.files.filter(
    ({ name }) => !isPackageIntroductionFilename(name) || name === selectedName
  )
  return files.length === index.files.length ? index : { ...index, files }
}

export const hasPackageResources = (index: PackageAttachmentIndex): boolean =>
  Boolean(index.resourceReferences?.length || index.files.some((file) => file.resource))
export const isPackageConnectorArchive = (file: PackageAttachmentIndex['files'][number]): boolean =>
  file.resource?.kind === 'connector' && /\.zip$/i.test(file.originalName)
export const hasPackageConnectorArchives = (index: PackageAttachmentIndex): boolean =>
  index.files.some(isPackageConnectorArchive)
export const hasNestedPackageAttachmentFolders = (index: PackageAttachmentIndex): boolean =>
  index.categories.some(({ parentId }) => Boolean(parentId))
export const hasExtendedPackageAttachmentCapacity = (index: PackageAttachmentIndex): boolean =>
  index.files.filter(({ resource }) => !resource).length > LEGACY_PACKAGE_ATTACHMENT_FILE_LIMIT

// A file with both identifiers is an explicitly confirmed replacement.
export const packageAttachmentDraftSchema = z
  .strictObject({
    baseRevision: z.number().int().nonnegative(),
    categories: z
      .array(draftCategory)
      .max(PACKAGE_ATTACHMENT_CATEGORY_LIMIT)
      .refine(validAttachmentCategories),
    files: z
      .array(
        z
          .strictObject({
            id: file.shape.id.optional(),
            pendingId: z.uuid().optional(),
            pendingPreview: z
              .strictObject({ sha256: file.shape.sha256, mimeType: z.string().optional() })
              .optional(),
            categoryId: categoryId.nullable(),
            deleted: z.boolean().optional(),
            canonicalName: file.shape.name.optional(),
            originalName: z.string().min(1),
            size: file.shape.size
          })
          .refine((f) => !!(f.id || f.pendingId))
      )
      .max(2 * PACKAGE_ATTACHMENT_FILE_LIMIT + PACKAGE_ATTACHMENT_LIMIT),
    introductionFormat: packageIntroductionFormatSchema.optional(),
    introduction: z.string().optional(),
    introductionPages: z.array(packageNotePageSchema).optional(),
    // Omitted preserves the stored layout, null replaces it with a flat file, [] is an entry-only folder.
    folderUploads: z
      .array(
        z.strictObject({
          path: z.string().max(512),
          size: file.shape.size,
          pendingId: z.uuid()
        })
      )
      .nullish(),
    excludedResourceKeys: z
      .array(z.string().max(530))
      .max(5 * PACKAGE_ATTACHMENT_LIMIT)
      .optional(),
    resourceUploads: z
      .array(packageResourceUploadSchema)
      .max(PACKAGE_ATTACHMENT_LIMIT)
      .refine(
        (uploads) => new Set(uploads.map(({ pendingId }) => pendingId)).size === uploads.length
      )
      .optional()
  })
  .refine(
    ({ folderUploads, introductionFormat }) =>
      !folderUploads ||
      (folderUploads.length < PACKAGE_MAX_ATTACHMENT_ENTRIES &&
        validIntroductionAssets(folderUploads, introductionFormat ?? 'md') &&
        new Set(folderUploads.map((a) => a.pendingId)).size === folderUploads.length)
  )
  .refine(
    ({ introduction, introductionFormat, introductionPages }) =>
      introductionPages === undefined ||
      (introduction === undefined && introductionFormat !== 'html'),
    'Package description pages require Markdown and cannot be combined with a full description.'
  )
export type PackageAttachmentDraft = z.infer<typeof packageAttachmentDraftSchema>

export function packageAttachmentFolderContents(
  draft: Pick<PackageAttachmentDraft, 'categories' | 'files'>,
  categoryId: string
): { categoryIds: Set<string>; files: PackageAttachmentDraft['files'] } {
  const categoryIds = new Set(
    draft.categories
      .filter(({ id }) =>
        packageAttachmentCategoryPath(draft.categories, id).some(
          (folder) => folder.id === categoryId
        )
      )
      .map(({ id }) => id)
  )
  const files = draft.files.filter(
    (file) => !file.deleted && file.categoryId && categoryIds.has(file.categoryId)
  )
  return { categoryIds, files }
}

export const packageAttachmentDraftFromIndex = (
  index: PackageAttachmentIndex | null | undefined
): PackageAttachmentDraft => ({
  baseRevision: index?.revision ?? 0,
  ...(index?.introductionFormat ? { introductionFormat: index.introductionFormat } : {}),
  categories:
    index?.categories.map(({ id, name, parentId }) => ({
      id,
      name,
      ...(parentId ? { parentId } : {})
    })) ?? [],
  files: (index ? filterInactivePackageIntroduction(index).files : []).map(
    ({ id, originalName, size, categoryId }) => ({
      id,
      originalName,
      size,
      categoryId
    })
  )
})

function availablePackageAttachmentName(
  name: string,
  pendingId: string | undefined,
  taken: ReadonlySet<string>
): string {
  if (isPackageIntroductionFilename(name)) return packageAttachmentKey(name)
  if (!pendingId || !taken.has(packageAttachmentKey(name))) return name
  let candidate = name
  const dot = name.lastIndexOf('.')
  const stem = dot < 0 ? name : name.slice(0, dot)
  const extension = dot < 0 ? '' : name.slice(dot)
  for (let suffix = 0; taken.has(packageAttachmentKey(candidate)); suffix++) {
    const prefix = 'att_' + pendingId + '-' + (suffix ? suffix + '-' : '')
    const byteBudget = 255 - prefix.length
    const tail = utf8Prefix(extension, byteBudget - 1)
    candidate = safePackageAttachmentName(
      prefix + utf8Prefix(stem, byteBudget - utf8.encode(tail).length) + tail
    )
  }
  return candidate
}

type DraftFile = PackageAttachmentDraft['files'][number]

export function packageAttachmentDraftNames(
  index: PackageAttachmentIndex | null | undefined,
  rows: readonly DraftFile[]
): Map<DraftFile, string> {
  const storedNames = new Map(index?.files.map(({ id, name }) => [id, name]))
  // Keep stored and previously assigned destinations reserved before allocating any new ones.
  const taken = new Set(Array.from(storedNames.values(), packageAttachmentKey))
  const names = new Map<DraftFile, string>()
  for (const row of rows) {
    if (row.deleted) continue
    const stored = row.id ? storedNames.get(row.id) : undefined
    if (stored) names.set(row, stored)
    else if (row.canonicalName !== undefined) {
      const name = row.canonicalName.normalize('NFC')
      const key = packageAttachmentKey(name)
      const originalKey = packageAttachmentKey(safePackageAttachmentName(row.originalName))
      if (
        !isPackageAttachmentName(name) ||
        isPackageIntroductionFilename(key) ||
        isPackageIntroductionFilename(originalKey) ||
        originalKey === 'attachment.json' ||
        taken.has(key)
      )
        throw new Error('Invalid package attachment filename.')
      names.set(row, name)
      taken.add(key)
    }
  }
  for (const row of rows) {
    if (row.deleted || names.has(row)) continue
    const name = availablePackageAttachmentName(
      safePackageAttachmentName(row.originalName),
      row.pendingId,
      taken
    )
    names.set(row, name)
    taken.add(packageAttachmentKey(name))
  }
  return names
}

const packageNoteResourceDirectory = '.resources'
const encodePackageNoteSegment = (value: string): string =>
  encodeURIComponent(value.toWellFormed()).replace(/[!'()*]|^\.{1,2}$/g, (characters) =>
    Array.from(
      characters,
      (character) => '%' + character.charCodeAt(0).toString(16).toUpperCase()
    ).join('')
  )

export const packageNoteFileDestination = (name: string): string =>
  './' + encodePackageNoteSegment(name.normalize('NFC'))

export const packageIntroductionAssetDestination = (path: string): string =>
  './' + path.split('/').map(encodePackageNoteSegment).join('/')

export const packageNoteResourceDestination = (
  resource: Pick<PackageResource, 'kind' | 'id'>
): string =>
  './' +
  packageNoteResourceDirectory +
  '/' +
  resource.kind +
  '/' +
  encodePackageNoteSegment(resource.id)

export function formatPackageNoteLink(label: string, destination: string): string {
  const escaped = label.replace(/[\r\n]+/g, ' ').replace(/[\\[\]*_\x60~<>&|!$]/g, '\\$&')
  return '[' + escaped + '](' + destination + ')'
}

type PackageNoteLinkTarget =
  { file: PackageAttachmentIndex['files'][number] } | { resource: PackageResource }

export function parsePackageNoteDestination(
  destination: string
): { name: string } | Pick<PackageResource, 'kind' | 'id'> | undefined {
  if (/[?#\\]/u.test(destination)) return undefined
  const path = destination.startsWith('./') ? destination.slice(2) : destination
  const segments = path.replace(/^attachment\//u, '').split('/')
  try {
    if (segments.length === 1) {
      const name = decodeURIComponent(segments[0]).normalize('NFC')
      if (!isPackageAttachmentName(name) || isPackageIntroductionFilename(name)) return undefined
      return { name }
    }
    if (segments.length === 3 && segments[0] === packageNoteResourceDirectory) {
      const kind = packageResourceKindSchema.safeParse(segments[1])
      if (!kind.success) return undefined
      const [, , encodedId] = segments
      const id = decodeURIComponent(encodedId)
      return { kind: kind.data, id }
    }
  } catch (error) {
    if (!(error instanceof URIError)) throw error
  }
  return undefined
}

export function resolvePackageNoteLink(
  index: PackageAttachmentIndex,
  destination: string
): PackageNoteLinkTarget | undefined {
  const target = parsePackageNoteDestination(destination)
  if (!target) return undefined
  if ('name' in target) {
    const file = index.files.find((file) => file.name.normalize('NFC') === target.name)
    return file ? { file } : undefined
  }
  const matches = (resource: PackageResource): boolean =>
    resource.kind === target.kind && resource.id === target.id
  const file = index.files.find((file) => file.resource && matches(file.resource))
  if (file) return { file }
  const resource = index.resourceReferences?.find(matches)
  return resource ? { resource } : undefined
}

export const packageAttachmentSelectionSchema = z.strictObject({
  index: packageAttachmentIndexSchema.nullable(),
  readOnly: z.boolean(),
  introduction: z.string().optional(),
  introductionPaths: z.array(z.string()).optional(),
  legacyHtmlSource: packageNoteSourceSchema.optional(),
  reservedFileCount: z.number().int().nonnegative().max(PACKAGE_ATTACHMENT_FILE_LIMIT).optional(),
  resources: z
    .array(packageResourceCandidateSchema)
    .max(2 * PACKAGE_ATTACHMENT_LIMIT)
    .optional()
})

export function getPackageAttachmentReservedFileCount(
  selection: Pick<z.infer<typeof packageAttachmentSelectionSchema>, 'index' | 'reservedFileCount'>,
  format: PackageIntroductionFormat
): number {
  // Hidden legacy files are retained when saving in the current format. A format change
  // replaces the introduction and writes an index containing only its new selection.
  return format === getPackageIntroductionFormat(selection.index)
    ? (selection.reservedFileCount ?? 0)
    : 0
}

export const packageAttachmentProjectSchema = z.strictObject({
  projectId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/)
})
export const packageAttachmentReferenceSchema = packageAttachmentProjectSchema.extend({
  sessionId: packageAttachmentProjectSchema.shape.projectId,
  attachmentId: file.shape.id
})
const archiveMemberPathSchema = z.string().min(1).max(8192)
export const packageAttachmentReadSchema = packageAttachmentReferenceSchema.extend({
  expectedSha256: file.shape.sha256.optional(),
  memberPath: archiveMemberPathSchema.optional(),
  expectedRevision: z.number().int().positive().optional(),
  relativePath: z
    .string()
    .refine(
      (path) => path.includes('/') && validIntroductionPath(path) && !!introductionAssetMime(path)
    )
    .optional(),
  encoding: z.enum(['utf8', 'base64']).optional(),
  offset: z.number().int().nonnegative().optional(),
  maxBytes: z.number().int().positive().optional()
})
export const packageAttachmentVersionSchema = packageAttachmentReferenceSchema.extend({
  expectedSha256: file.shape.sha256
})
export const packageAttachmentDeleteSchema = packageAttachmentVersionSchema

// Draft references are accepted only by preview reads, never by persisted attachment actions.
const pendingPreviewId = z.templateLiteral(['pending_', z.uuid(), '_', z.uuid()])
export const pendingAttachmentPreviewId = (operationId: string, pendingId: string): string =>
  `pending_${operationId}_${pendingId}`
export const isPendingAttachmentPreview = (path: string): boolean => path.startsWith('pending_')
export function parsePendingAttachmentPreviewId(
  id: string
): { operationId: string; pendingId: string } | undefined {
  if (!isPendingAttachmentPreview(id)) return undefined
  const [, operationId, pendingId] = pendingPreviewId.parse(id).split('_')
  return { operationId, pendingId }
}
const previewReference = { attachmentId: z.union([file.shape.id, pendingPreviewId]) }
export const packageAttachmentPreviewVersionSchema = packageAttachmentVersionSchema.extend({
  ...previewReference,
  inspectOnly: z.literal(true).optional()
})
export const packageAttachmentPreviewReadSchema =
  packageAttachmentReadSchema.extend(previewReference)

const attachmentPreviewSchema = z.discriminatedUnion('status', [
  z.strictObject({
    status: z.literal('file'),
    kind: packageResourceKindSchema.optional(),
    archiveSupported: z.literal(true).optional()
  }),
  z.strictObject({ status: z.literal('invalid'), kind: packageResourceKindSchema }),
  z.strictObject({
    status: z.literal('archive'),
    kind: z.union([packageResourceKindSchema, z.literal('html')]),
    reused: z.boolean(),
    entry: archiveMemberPathSchema,
    members: z.array(
      z.strictObject({
        path: archiveMemberPathSchema,
        size: z.number().int().nonnegative()
      })
    )
  })
])
export type PackageAttachmentPreview = z.infer<typeof attachmentPreviewSchema>

export const isPackageAttachmentZip = (file: { name: string; originalName: string }): boolean =>
  /\.zip$/i.test(file.originalName) || /\.zip$/i.test(file.name)

export const packageAttachmentPreviewPath = (id: string, sha256: string): string =>
  `${id}:${sha256}`
export function parsePackageAttachmentPreviewPath(path: string): {
  attachmentId: string
  expectedSha256: string
} {
  const [attachmentId, expectedSha256, extra] = path.split(':', 3)
  if (extra !== undefined) throw new Error('Invalid package attachment preview reference.')
  return packageAttachmentPreviewVersionSchema
    .pick({ attachmentId: true, expectedSha256: true })
    .parse({
      attachmentId,
      expectedSha256
    })
}
export const packageAttachmentMemberPreviewPath = (
  archivePath: string,
  memberPath: string
): string => archivePath + '/' + memberPath

export function parsePackageAttachmentContentPath(path: string): {
  attachmentId: string
  expectedSha256: string
  memberPath?: string
} {
  const separator = path.indexOf('/')
  if (separator < 0) return parsePackageAttachmentPreviewPath(path)
  return {
    ...parsePackageAttachmentPreviewPath(path.slice(0, separator)),
    memberPath: archiveMemberPathSchema.parse(path.slice(separator + 1))
  }
}

export const packageAttachmentStageSchema = packageAttachmentReferenceSchema.extend({
  targetSessionId: packageAttachmentProjectSchema.shape.projectId
})
const packageAttachmentResourceStatusSchema = z.strictObject({
  kind: packageResourceKindSchema,
  name: z.string(),
  sessionTitle: z.string(),
  items: z
    .array(
      z.strictObject({ name: z.string(), status: z.enum(['imported', 'missing', 'different']) })
    )
    .min(1)
})
export type PackageAttachmentResourceStatus = z.infer<typeof packageAttachmentResourceStatusSchema>
export const packageAttachmentCommandContracts = {
  resourceStatus: defineApplicationCommandContract(
    z.tuple([packageAttachmentVersionSchema]),
    packageAttachmentResourceStatusSchema.nullable()
  ),
  list: defineApplicationCommandContract(
    z.tuple([packageAttachmentProjectSchema]),
    z.array(
      z.strictObject({
        index: packageAttachmentIndexSchema,
        title: z.string(),
        hasIntroductionDirectory: z.boolean().optional(),
        readOnly: z.boolean()
      })
    )
  ),
  preparePreview: defineApplicationCommandContract(
    z.tuple([packageAttachmentPreviewVersionSchema]),
    attachmentPreviewSchema
  ),
  read: defineApplicationCommandContract(
    z.tuple([packageAttachmentPreviewReadSchema]),
    z.strictObject({
      content: z.string(),
      encoding: z.enum(['utf8', 'base64']),
      size: z.number().int().nonnegative(),
      truncated: z.boolean(),
      offset: z.number().int().nonnegative().optional(),
      nextOffset: z.number().int().nonnegative().optional()
    })
  ),
  delete: defineApplicationCommandContract(z.tuple([packageAttachmentDeleteSchema]), z.void()),
  stageForChat: defineApplicationCommandContract(
    z.tuple([packageAttachmentStageSchema]),
    uploadedAttachmentSchema
  )
}
export type PackageAttachmentReference = z.infer<typeof packageAttachmentReferenceSchema>
export type PackageAttachmentGroup = {
  hasIntroductionDirectory?: boolean
  index: PackageAttachmentIndex
  title: string
  readOnly: boolean
}
export interface PackageAttachmentApi {
  resourceStatus(
    request: z.infer<typeof packageAttachmentVersionSchema>
  ): Promise<PackageAttachmentResourceStatus | null>
  list(request: z.infer<typeof packageAttachmentProjectSchema>): Promise<PackageAttachmentGroup[]>
  preparePreview(
    request: z.infer<typeof packageAttachmentPreviewVersionSchema>
  ): Promise<PackageAttachmentPreview>
  read(
    request: z.infer<typeof packageAttachmentPreviewReadSchema>
  ): Promise<import('./artifacts').ArtifactPreviewResult>
  delete(request: z.infer<typeof packageAttachmentDeleteSchema>): Promise<void>
  stageForChat(
    request: z.infer<typeof packageAttachmentStageSchema>
  ): Promise<import('./uploads').UploadedAttachment>
}
export type PackageAttachmentDropResult = {
  files: { root: number; relative: string }[]
  skipped: number
  limitReached?: true
}
export const PACKAGE_ATTACHMENT_DROP_VISIT_LIMIT = 2048
export const PACKAGE_ATTACHMENT_DROP_DEPTH_LIMIT = 32
