import { z } from 'zod'
import { LITERATURE_CSL_MAX_BYTES } from '@aipoch/literature-citations/contracts'
import { defineApplicationCommandContract, validationCodec } from './application-command-contract'

export const TEAM_LITERATURE_FILE_LIMITS = {
  attachment: 110 * 1024 * 1024,
  journal: 32 * 1024 * 1024,
  style: LITERATURE_CSL_MAX_BYTES
} as const

// Keep server field names in responses and use camelCase for desktop requests.
const id = z.string().regex(/^[A-Za-z0-9_-]{3,96}$/u)
const localId = z.string().min(1).max(200)
const time = z.iso.datetime({ offset: true })
const count = z.number().int().nonnegative()
const revision = count.positive()
const year = z.number().int().min(1).max(9999)
const boundedText = (max: number): z.ZodString =>
  z
    .string()
    .max(max * 2)
    .refine(
      (value) => !value.includes('\0') && (value.length <= max || Array.from(value).length <= max)
    )
const text = boundedText(100_000)
const title = boundedText(2000).refine((value) => value.trim().length > 0)
const sha256 = z.string().regex(/^[a-f0-9]{64}$/u)
const object = z.record(z.string(), z.json())
const objectList = z.array(object).max(200)
const attachmentKind = z.enum(['fullText', 'supplement', 'other'])
const readingStatus = z.enum(['unread', 'reading', 'read'])
const status = z.enum(['active', 'deleted'])
const rating = count.max(5)
export const teamLiteratureDuplicatePolicySchema = z.enum([
  'reuse',
  'separate',
  'fill-missing',
  'update-existing'
])
export type TeamLiteratureDuplicatePolicy = z.infer<typeof teamLiteratureDuplicatePolicySchema>
const itemType = z.enum([
  'journalArticle',
  'book',
  'bookSection',
  'conferencePaper',
  'thesis',
  'report',
  'preprint',
  'webpage',
  'patent',
  'newspaperArticle',
  'magazineArticle',
  'dataset',
  'document'
])
const person = z.object({ id, display_name: z.string() })
const identifier = z.strictObject({
  scheme: boundedText(32).refine((value) => value.trim().length > 0),
  value: boundedText(2048).refine((value) => value.trim().length > 0),
  isPrimary: z.boolean().optional()
})
const wireIdentifier = z.object(identifier.shape)

const bibliography = z.strictObject({
  itemType,
  title,
  abstract: text,
  issued_text: text,
  issued_year: year.nullable(),
  container_title: text,
  short_title: text,
  language: text,
  rights: text,
  url: text,
  accessed_at: time.nullable(),
  citation_key: boundedText(512).nullable(),
  extra: text,
  creators: objectList,
  identifiers: z.array(identifier).max(200),
  type_fields: object,
  collection_ids: z.array(id)
})

export const teamLiteratureItemInputSchema = bibliography.partial().required({
  itemType: true,
  title: true
})

const itemSchema = z.object({
  ...bibliography.shape,
  identifiers: z.array(wireIdentifier).max(200),
  id,
  status,
  metadata_revision: revision,
  deleted_at: time.nullable(),
  created_at: time,
  updated_at: time
})

export const teamLiteratureAttachmentSchema = z.object({
  id,
  kind: attachmentKind,
  title: z.string(),
  filename: z.string(),
  content_type: z.string(),
  size_bytes: count,
  sha256,
  page_count: revision.nullable(),
  created_at: time,
  can_delete: z.boolean().optional()
})

const overviewInput = z.strictObject({
  source_key: z.string().min(1).max(512),
  language: z
    .string()
    .min(1)
    .max(64)
    .refine((value) => !value.includes(':')),
  coverage: z.union([object, z.array(z.json()), z.string()]),
  model: z.union([object, z.array(z.json()), z.string()]),
  sections: z.union([object, z.array(z.json())]),
  attachment_id: id.optional(),
  mind_map: z.union([object, z.array(z.json()), z.string()]).nullish()
})
const overviewView = z.object({ ...overviewInput.shape, author: person, updated_at: time })

export const teamLiteratureItemDetailSchema = z.object({
  item: itemSchema,
  owner: person,
  updated_by: person,
  attachments: z.array(teamLiteratureAttachmentSchema),
  user_state: z.object({
    reading_status: readingStatus,
    rating,
    personal_note: z.string(),
    updated_at: time.nullable()
  }),
  has_pdf: z.boolean(),
  has_overview: z.boolean(),
  retracted: z.boolean(),
  can_delete: z.boolean(),
  sources: objectList.nullish(),
  publication_check: object.nullish(),
  journal_binding: object.nullish(),
  overviews: z.record(z.string(), overviewView).nullish()
})

export const teamLiteratureCollectionSchema = z.object({
  id,
  parent_id: id.nullable(),
  name: z.string(),
  description: z.string(),
  revision,
  owner_user_id: id,
  active_item_count: count,
  created_at: time,
  updated_at: time
})

export const teamLiteratureJournalDatasetSchema = z.object({
  id,
  name: z.string().nullable(),
  source: z.string().min(1).max(400),
  year,
  revision,
  fields: z.array(z.json()),
  entry_count: count,
  size_bytes: count,
  sha256,
  created_at: time,
  updated_at: time
})

export const teamLiteratureCitationStyleSchema = z.object({
  id,
  style_id: z.string(),
  title: z.string(),
  summary: z.string(),
  rights: z.string(),
  sha256,
  size_bytes: count,
  created_at: time,
  updated_at: time
})

export const teamLiteratureLookupMatchSchema = z.object({
  scheme: z.string(),
  normalized_value: z.string(),
  item_id: id,
  title: z.string(),
  has_pdf: z.boolean(),
  has_overview: z.boolean(),
  owner: person
})

export const teamLiteratureSummarySchema = z.object({
  role: z.enum(['org_admin', 'member']).optional(),
  org_name: z.string().optional(),
  quota_bytes: count,
  used_bytes: count,
  literature_used_bytes: count.optional(),
  cases_used_bytes: count.optional(),
  max_attachment_bytes: count,
  active_item_count: count,
  trash_item_count: count,
  collections: z.array(teamLiteratureCollectionSchema),
  journal_datasets: z.array(teamLiteratureJournalDatasetSchema),
  citation_styles: z.array(teamLiteratureCitationStyleSchema)
})

export const teamLiteratureConflictDetailSchema = z.object({
  current_item: teamLiteratureItemDetailSchema.optional(),
  current_collection: teamLiteratureCollectionSchema.optional(),
  current_revision: count.optional()
})

export const teamLiteratureLocalLinkStateSchema = z.strictObject({
  localItemId: localId,
  syncedMetadataRevision: count,
  hasRemoteUpdate: z.boolean()
})

// Strict IPC objects prevent the get schema from stripping reused from create responses.
const itemWithLocalState = z.strictObject({
  ...teamLiteratureItemDetailSchema.shape,
  localLink: teamLiteratureLocalLinkStateSchema.optional(),
  cachedAttachmentIds: z.array(id)
})

const collectionResponse = z.object({ collection: teamLiteratureCollectionSchema })
const attachmentResponse = z.object({
  attachment: teamLiteratureAttachmentSchema,
  instant: z.boolean()
})
const page = z.object({
  total: count,
  page: revision,
  page_size: revision.max(100)
})

export const teamLiteratureWireResponses = {
  summary: teamLiteratureSummarySchema,
  list: page.extend({ items: z.array(teamLiteratureItemDetailSchema) }),
  get: teamLiteratureItemDetailSchema,
  lookup: z.object({ matches: z.array(teamLiteratureLookupMatchSchema) }),
  create: teamLiteratureItemDetailSchema.extend({
    reused: z.boolean(),
    metadata_updated: z.boolean().optional()
  }),
  patch: teamLiteratureItemDetailSchema,
  delete: z.strictObject({}),
  createCollection: collectionResponse,
  patchCollection: collectionResponse,
  deleteCollection: z.strictObject({}),
  uploadAttachment: attachmentResponse,
  publishJournalDataset: z.object({ dataset: teamLiteratureJournalDatasetSchema }),
  publishCitationStyle: z.object({ style: teamLiteratureCitationStyleSchema }),
  downloadBlob: z.object({
    url: z.url(),
    expires_at: time,
    filename: z.string(),
    size_bytes: count,
    sha256
  }),
  downloadStyle: teamLiteratureCitationStyleSchema.extend({ content: z.string() }),
  deleteAsset: z.strictObject({})
} as const

const query = z.strictObject({
  q: boundedText(2000).optional(),
  collectionId: id.optional(),
  yearFrom: year.optional(),
  yearTo: year.optional(),
  itemType: itemType.optional(),
  hasPdf: z.boolean().optional(),
  readingStatus: readingStatus.optional(),
  status: status.optional(),
  sort: z.enum(['updated', 'created', 'title', 'year', 'rating']).optional(),
  order: z.enum(['asc', 'desc']).optional(),
  page: revision.max(2_147_483_647).optional(),
  pageSize: revision.max(100).optional()
})

const connectionKey = z.string().max(4096).optional()
const operation = <Action extends string>(
  action: Action
): z.ZodObject<
  { action: z.ZodLiteral<Action>; connectionKey: typeof connectionKey },
  z.core.$strict
> => z.strictObject({ action: z.literal(action), connectionKey })
const collectionChanges = {
  name: z.string().trim().min(1).max(200),
  description: z.string().max(10_000).optional(),
  parentId: id.nullish()
}
const filePath = z
  .string()
  .min(1)
  .max(32_768)
  .refine((value) => !value.includes('\0'))

export const teamLiteratureRequestSchema = z.discriminatedUnion('action', [
  operation('summary'),
  operation('list').extend({ query }),
  operation('get').extend({ itemId: id }),
  operation('lookup').extend({ identifiers: z.array(identifier).min(1).max(200) }),
  operation('create').extend({
    item: teamLiteratureItemInputSchema,
    sources: objectList.optional(),
    clientRequestId: z.string().min(1).max(200).optional(),
    duplicatePolicy: teamLiteratureDuplicatePolicySchema.optional()
  }),
  operation('patch')
    .extend({
      itemId: id,
      expectedMetadataRevision: revision.optional(),
      item: bibliography.partial().optional(),
      sources: objectList.optional(),
      publicationCheck: object.optional(),
      journalBinding: object.nullish(),
      overview: overviewInput.optional(),
      status: z.literal('active').optional(),
      userState: z
        .strictObject({
          readingStatus: readingStatus.optional(),
          rating: rating.optional(),
          personalNote: text.optional()
        })
        .optional()
    })
    .refine(
      ({ item, sources, expectedMetadataRevision }) =>
        (item === undefined && sources === undefined) || expectedMetadataRevision !== undefined
    ),
  operation('delete').extend({ itemId: id, permanent: z.boolean().optional() }),
  operation('createCollection').extend(collectionChanges),
  operation('patchCollection').extend({
    ...collectionChanges,
    name: collectionChanges.name.optional(),
    collectionId: id,
    expectedRevision: revision.optional(),
    addItemIds: z.array(id).max(200).optional(),
    removeItemIds: z.array(id).max(200).optional()
  }),
  operation('deleteCollection').extend({ collectionId: id }),
  operation('shareFromLocal').extend({
    localItemIds: z.array(localId).min(1).max(200),
    collectionIds: z.array(id).max(200).optional(),
    includeAttachments: z.boolean().optional(),
    duplicatePolicy: teamLiteratureDuplicatePolicySchema.optional()
  }),
  operation('uploadAttachment').extend({
    itemId: id,
    filePath,
    attachmentKind,
    title: z.string().max(2000).optional()
  }),
  operation('deleteAttachment').extend({ attachmentId: id }),
  operation('ensureAttachmentCached').extend({ itemId: id, attachmentId: id }),
  operation('materializeToLocal').extend({
    itemId: id,
    projectId: localId.optional(),
    syncIfOutdated: z.boolean().optional(),
    includeAttachments: z.boolean().optional()
  }),
  operation('syncTeamResources'),
  operation('importJournalDatasetToLocal').extend({ remoteDatasetId: id }),
  operation('importCitationStyleToLocal').extend({ remoteStyleId: id }),
  operation('publishJournalDataset').extend({ datasetId: localId }),
  operation('deleteJournalDataset').extend({ remoteDatasetId: id }),
  operation('publishCitationStyle')
    .extend({
      filePath: filePath.optional(),
      content: z.string().min(1).max(LITERATURE_CSL_MAX_BYTES).optional(),
      replace: z.boolean().optional()
    })
    .refine(({ filePath, content }) => (filePath === undefined) !== (content === undefined)),
  operation('deleteCitationStyle').extend({ remoteStyleId: id })
])

export const teamLiteratureResponses = {
  summary: teamLiteratureWireResponses.summary,
  list: page.extend({ items: z.array(itemWithLocalState) }),
  get: itemWithLocalState,
  lookup: teamLiteratureWireResponses.lookup,
  create: itemWithLocalState.extend({
    reused: z.boolean(),
    metadata_updated: z.boolean().optional()
  }),
  patch: itemWithLocalState,
  delete: teamLiteratureWireResponses.delete,
  createCollection: collectionResponse,
  patchCollection: collectionResponse,
  deleteCollection: teamLiteratureWireResponses.deleteCollection,
  shareFromLocal: z.strictObject({
    items: z.array(
      z.strictObject({
        localItemId: localId,
        remoteItemId: id,
        reused: z.boolean(),
        metadataUpdated: z.boolean().optional(),
        attachmentsUploaded: count
      })
    )
  }),
  uploadAttachment: attachmentResponse,
  deleteAttachment: teamLiteratureWireResponses.deleteAsset,
  ensureAttachmentCached: z.strictObject({
    filePath,
    sha256,
    sizeBytes: count,
    contentType: z.string(),
    filename: z.string()
  }),
  materializeToLocal: z.strictObject({
    localItemId: localId,
    created: z.boolean(),
    synced: z.boolean(),
    syncedMetadataRevision: count
  }),
  syncTeamResources: z.strictObject({
    journalsSynced: count,
    journalsRemoved: count,
    stylesSynced: count,
    stylesRemoved: count,
    failedJournalIds: z.array(id).optional()
  }),
  importJournalDatasetToLocal: z.strictObject({ datasetId: localId, created: z.boolean() }),
  importCitationStyleToLocal: z.strictObject({ styleId: localId }),
  publishJournalDataset: teamLiteratureWireResponses.publishJournalDataset,
  deleteJournalDataset: teamLiteratureWireResponses.deleteAsset,
  publishCitationStyle: teamLiteratureWireResponses.publishCitationStyle,
  deleteCitationStyle: teamLiteratureWireResponses.deleteAsset
} as const

export const teamLiteratureServerErrorSchema = z.enum([
  'INVALID_REQUEST',
  'INVALID_CSL',
  'INVALID_JOURNAL_BUNDLE',
  'CSRF_INVALID',
  'LITERATURE_FORBIDDEN',
  'ITEM_NOT_FOUND',
  'COLLECTION_NOT_FOUND',
  'ASSET_NOT_FOUND',
  'UPLOAD_TIMEOUT',
  'REVISION_CONFLICT',
  'LITERATURE_AMBIGUOUS_MATCH',
  'COLLECTION_NAME_CONFLICT',
  'STYLE_ID_CONFLICT',
  'LITERATURE_SESSION_CHANGED',
  'BLOB_NOT_FOUND',
  'BLOB_CLEANUP_PENDING',
  'ASSET_TOO_LARGE',
  'REQUEST_TOO_LARGE',
  'STORAGE_QUOTA_EXCEEDED',
  'UNSUPPORTED_MEDIA_TYPE',
  'UPLOAD_BUSY',
  'STORAGE_NOT_CONFIGURED',
  'STORAGE_UNAVAILABLE'
])
const teamLiteratureErrorSchema = z.union([
  teamLiteratureServerErrorSchema,
  z.enum([
    'unavailable',
    'cancelled',
    'network',
    'timeout',
    'invalid-response',
    'invalid-download',
    'local-item-unavailable',
    'local-file-unavailable',
    'invalid-local-metadata',
    'unknown'
  ])
])

const failure = z.strictObject({
  ok: z.literal(false),
  error: teamLiteratureErrorSchema,
  message: z.string().optional(),
  conflict: teamLiteratureConflictDetailSchema.optional()
})
const success = z.strictObject({
  ok: z.literal(true),
  data: z.union(Object.values(teamLiteratureResponses))
})

export const teamLiteratureContract = defineApplicationCommandContract(
  validationCodec(z.tuple([teamLiteratureRequestSchema])),
  validationCodec(z.discriminatedUnion('ok', [success, failure]))
)

export type TeamLiteratureSummary = z.infer<typeof teamLiteratureSummarySchema>
export type TeamLiteratureItemDetail = z.infer<typeof teamLiteratureItemDetailSchema>
export type TeamLiteratureAttachment = z.infer<typeof teamLiteratureAttachmentSchema>
export type TeamLiteratureCollection = z.infer<typeof teamLiteratureCollectionSchema>
export type TeamLiteratureJournalDataset = z.infer<typeof teamLiteratureJournalDatasetSchema>
export type TeamLiteratureCitationStyle = z.infer<typeof teamLiteratureCitationStyleSchema>
export type TeamLiteratureLookupMatch = z.infer<typeof teamLiteratureLookupMatchSchema>
export type TeamLiteratureLocalLinkState = z.infer<typeof teamLiteratureLocalLinkStateSchema>
export type TeamLiteratureConflictDetail = z.infer<typeof teamLiteratureConflictDetailSchema>
export type TeamLiteratureWireResponse = {
  [Key in keyof typeof teamLiteratureWireResponses]: z.infer<
    (typeof teamLiteratureWireResponses)[Key]
  >
}
export type TeamLiteratureRequest = z.infer<typeof teamLiteratureRequestSchema>
export type TeamLiteratureResponse = {
  [Key in keyof typeof teamLiteratureResponses]: z.infer<(typeof teamLiteratureResponses)[Key]>
}
export type TeamLiteratureErrorCode = z.infer<typeof teamLiteratureErrorSchema>
export type TeamLiteratureResult<Data = TeamLiteratureResponse[keyof TeamLiteratureResponse]> =
  { ok: true; data: Data } | z.infer<typeof failure>

export type TeamLiteratureCommand = <Request extends TeamLiteratureRequest>(
  request: Request
) => Promise<TeamLiteratureResult<TeamLiteratureResponse[Request['action']]>>
