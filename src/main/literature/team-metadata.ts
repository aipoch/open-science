import { z } from 'zod'
import {
  LITERATURE_IDENTIFIER_SCHEMES,
  literatureCreatorInputSchema
} from '@aipoch/literature-citations/contracts'
import {
  literatureItemInputSchema,
  literatureSourceInputSchema,
  type LiteratureItemInput,
  type LiteratureSourceInput,
  type LiteratureSourceRecordView
} from '@aipoch/literature-library/contracts'
import {
  teamLiteratureItemInputSchema,
  type TeamLiteratureItemDetail,
  type TeamLiteratureRequest
} from '../../shared/team-literature'
import { TeamLiteratureFailure } from './team-files'

type ShareRequest = Extract<TeamLiteratureRequest, { action: 'create' }>

const privateFields = new Set([
  'readingstatus',
  'rating',
  'personalnote',
  'personalnotes',
  'annotation',
  'annotations',
  'pdfannotation',
  'pdfannotations'
])

// 来源证据和类型字段允许嵌套 JSON。逐层移除私有阅读状态和批注。
function stripPrivateFields(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripPrivateFields)
  if (typeof value !== 'object' || value === null) return value
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => !privateFields.has(key.replaceAll(/[^a-z]/giu, '').toLowerCase()))
      .map(([key, child]) => [key, stripPrivateFields(child)])
  )
}

const sharedObject = z.record(z.string(), z.json())

export function sharedLiteratureObject(value: unknown): z.infer<typeof sharedObject> {
  const result = sharedObject.safeParse(stripPrivateFields(value))
  if (!result.success) throw new TeamLiteratureFailure('invalid-local-metadata')
  return result.data
}

export function toSharedLiteratureItem(
  item: LiteratureItemInput,
  collections: string[] | undefined
): ShareRequest['item'] {
  // 本地 review 和 standard 在服务器没有同名类型，保留可用的通用类型。
  const itemType = { review: 'journalArticle', standard: 'document' } as const
  const result = teamLiteratureItemInputSchema.safeParse({
    itemType:
      item.itemType === 'review' || item.itemType === 'standard'
        ? itemType[item.itemType]
        : item.itemType,
    title: item.title,
    abstract: item.abstract,
    issued_text: item.issuedText,
    issued_year: item.issuedYear || null,
    container_title: item.containerTitle,
    short_title: item.shortTitle,
    language: item.language,
    rights: item.rights,
    url: item.url,
    accessed_at: item.accessedAt === undefined ? null : new Date(item.accessedAt).toISOString(),
    citation_key: item.citationKey,
    extra: item.extra,
    creators: item.creators.map(sharedLiteratureObject),
    identifiers: item.identifiers.map(({ scheme, value, isPrimary }) => ({
      scheme,
      value,
      ...(isPrimary ? { isPrimary } : {})
    })),
    type_fields: sharedLiteratureObject(item.typeFields),
    collection_ids: collections
  })
  if (!result.success) throw new TeamLiteratureFailure('invalid-local-metadata')
  return result.data
}

export function toSharedLiteratureSources(
  sources: LiteratureSourceRecordView[]
): NonNullable<ShareRequest['sources']> {
  return sources.map(({ provider, externalId, sourceUrl, rawMetadata }) =>
    sharedLiteratureObject({
      provider,
      ...(externalId !== undefined ? { externalId } : {}),
      ...(sourceUrl !== undefined ? { sourceUrl } : {}),
      rawMetadata
    })
  )
}

export function toLocalLiteratureItem(
  { item }: TeamLiteratureItemDetail,
  existing?: LiteratureItemInput
): LiteratureItemInput {
  const result = literatureItemInputSchema.safeParse({
    itemType:
      item.itemType === 'newspaperArticle' || item.itemType === 'magazineArticle'
        ? 'document'
        : item.itemType,
    title: item.title,
    abstract: item.abstract,
    issuedText: item.issued_text,
    issuedYear: item.issued_year ?? undefined,
    containerTitle: item.container_title,
    shortTitle: item.short_title,
    language: item.language,
    rights: item.rights,
    url: item.url,
    accessedAt: item.accessed_at ? Math.max(0, Date.parse(item.accessed_at)) : undefined,
    citationKey: item.citation_key ?? undefined,
    extra: item.extra,
    typeFields: item.type_fields,
    creators: item.creators.flatMap((entry) => {
      const creator = literatureCreatorInputSchema.safeParse(entry)
      return creator.success ? [creator.data] : []
    }),
    identifiers: item.identifiers.map(({ scheme, value, isPrimary }) => ({
      scheme: LITERATURE_IDENTIFIER_SCHEMES.find((known) => known === scheme) ?? 'other',
      value: LITERATURE_IDENTIFIER_SCHEMES.some((known) => known === scheme)
        ? value
        : scheme + ':' + value,
      isPrimary
    })),
    rating: existing?.rating,
    personalNote: existing?.personalNote
  })
  if (!result.success) throw new TeamLiteratureFailure('invalid-local-metadata')
  return result.data
}

export function toLocalLiteratureSources(
  remote: TeamLiteratureItemDetail,
  scopeKey: string
): LiteratureSourceInput[] {
  const sources = (remote.sources ?? []).flatMap((entry) => {
    const source = literatureSourceInputSchema.safeParse(entry)
    return source.success ? [source.data] : []
  })
  return [
    ...sources,
    {
      provider: 'team-literature',
      externalId: scopeKey + ':' + remote.item.id,
      rawMetadata: { metadataRevision: remote.item.metadata_revision }
    }
  ]
}
