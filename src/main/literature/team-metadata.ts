import { z } from 'zod'
import { isSensitiveUrlQueryKey } from '@aipoch/diagnostics'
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
  literatureOverviewMindMapSchema,
  literatureOverviewReadySchema,
  literatureOverviewSectionsSchema,
  sharedLiteratureOverviewSchema,
  type literatureOverviewSource
} from '../../shared/literature-overview'
import {
  teamLiteratureItemInputSchema,
  type TeamLiteratureItemDetail,
  type TeamLiteratureRequest
} from '../../shared/team-literature'
import { TeamLiteratureFailure } from './team-files'
import type { SharedOverviewEntry } from './overview'

type ShareRequest = Extract<TeamLiteratureRequest, { action: 'create' }>

const privateFields = new Set([
  'readingstatus',
  'rating',
  'personalnote',
  'personalnotes',
  'annotation',
  'annotations',
  'pdfannotation',
  'pdfannotations',
  'downloadurl',
  'pdfdownloadurl',
  'signedurl',
  'accesstoken',
  'authorization'
])

// Omit the entire link: removing just the signature can leave an unusable private URL.
function isPrivateUrl(value: unknown): boolean {
  if (typeof value !== 'string' || !/[?@#]/u.test(value)) return false
  const url = URL.parse(value, 'https://example.invalid')
  if (!url) return false
  if (url.username || url.password || [...url.searchParams.keys()].some(isSensitiveUrlQueryKey))
    return true
  if (!url.hash) return false
  const fragment = url.hash.slice(1)
  const params = new URLSearchParams(fragment.slice(fragment.indexOf('?') + 1))
  return [...params.keys()].some(isSensitiveUrlQueryKey)
}

function stripPrivateFields(value: unknown): unknown {
  if (Array.isArray(value))
    return value.filter((child) => !isPrivateUrl(child)).map(stripPrivateFields)
  if (typeof value !== 'object' || value === null) return value
  return Object.fromEntries(
    Object.entries(value)
      .filter(
        ([key, child]) =>
          !privateFields.has(key.replaceAll(/[^a-z]/giu, '').toLowerCase()) && !isPrivateUrl(child)
      )
      .map(([key, child]) => [key, stripPrivateFields(child)])
  )
}

const sharedObject = z.record(z.string(), z.json())

export function sharedLiteratureObject(value: unknown): z.infer<typeof sharedObject> {
  const result = sharedObject.safeParse(stripPrivateFields(value))
  if (!result.success) throw new TeamLiteratureFailure('invalid-local-metadata')
  return result.data
}

const LOCAL_ITEM_TYPE_FIELD = 'openScienceLocalItemType'
const LOSSY_LOCAL_ITEM_TYPES = {
  review: 'journalArticle',
  standard: 'document'
} as const

export function toSharedLiteratureItem(
  item: LiteratureItemInput,
  collections: string[] | undefined
): ShareRequest['item'] {
  // The server lacks review and standard types. Preserve the local type in type_fields for import.
  const typeFields = sharedLiteratureObject(item.typeFields)
  delete typeFields[LOCAL_ITEM_TYPE_FIELD]
  const sharedItemType =
    item.itemType === 'review' || item.itemType === 'standard'
      ? LOSSY_LOCAL_ITEM_TYPES[item.itemType]
      : item.itemType
  if (item.itemType === 'review' || item.itemType === 'standard') {
    typeFields[LOCAL_ITEM_TYPE_FIELD] = item.itemType
  }
  const result = teamLiteratureItemInputSchema.safeParse({
    itemType: sharedItemType,
    title: item.title,
    abstract: item.abstract,
    issued_text: item.issuedText,
    issued_year: item.issuedYear || null,
    container_title: item.containerTitle,
    short_title: item.shortTitle,
    language: item.language,
    rights: item.rights,
    ...(!isPrivateUrl(item.url) ? { url: item.url } : {}),
    accessed_at: item.accessedAt === undefined ? null : new Date(item.accessedAt).toISOString(),
    citation_key: item.citationKey,
    extra: item.extra,
    creators: item.creators.map(sharedLiteratureObject),
    identifiers: item.identifiers.map(({ scheme, value, isPrimary }) => ({
      scheme,
      value,
      ...(isPrimary ? { isPrimary } : {})
    })),
    type_fields: typeFields,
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
  const { [LOCAL_ITEM_TYPE_FIELD]: preservedItemType, ...typeFields } = item.type_fields
  const restoredItemType =
    (preservedItemType === 'review' ||
      (preservedItemType === undefined && existing?.itemType === 'review')) &&
    item.itemType === 'journalArticle'
      ? 'review'
      : (preservedItemType === 'standard' ||
            (preservedItemType === undefined && existing?.itemType === 'standard')) &&
          item.itemType === 'document'
        ? 'standard'
        : item.itemType === 'newspaperArticle' || item.itemType === 'magazineArticle'
          ? 'document'
          : item.itemType
  const result = literatureItemInputSchema.safeParse({
    itemType: restoredItemType,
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
    typeFields,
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

export function toLocalLiteratureOverviews(
  remote: TeamLiteratureItemDetail,
  source: ReturnType<typeof literatureOverviewSource>
): SharedOverviewEntry[] {
  // The server keeps each publisher's source and language. Keep the newest usable copy per
  // language, with the newest overall first for readers using a different locale.
  const views = Object.values(remote.overviews ?? {}).sort(
    (a, b) => Date.parse(b.updated_at) - Date.parse(a.updated_at)
  )
  const shared = new Map<string, SharedOverviewEntry>()
  for (const view of views) {
    const sharedLanguage = view.language.trim()
    const language = sharedLanguage.toLowerCase()
    if (shared.has(language)) continue
    const mindMap = literatureOverviewMindMapSchema.safeParse(view.mind_map).data
    const sections = literatureOverviewSectionsSchema.safeParse(view.sections)
    const sharedSections = sections.success
      ? []
      : Object.entries(view.sections).flatMap(([label, value]) =>
          typeof value === 'string' && value.trim()
            ? [{ label: Array.isArray(view.sections) ? undefined : label, text: value.trim() }]
            : []
        )
    if (!sections.success && !sharedSections.length && !mindMap) continue
    const coverage = literatureOverviewReadySchema.shape.coverage.safeParse(view.coverage).data
    const attachment = remote.attachments.find(({ id }) => id === view.attachment_id)
    const document = source.document
    const attachmentVersionId =
      document &&
      attachment?.sha256 === document.checksum &&
      attachment.size_bytes === document.sizeBytes
        ? document.attachmentVersionId
        : undefined
    const overview = sharedLiteratureOverviewSchema.safeParse({
      sourceKey: source.key,
      sharedLanguage,
      coverage,
      model: typeof view.model === 'string' ? view.model.trim() || undefined : undefined,
      sections: sections.data ?? {
        question: null,
        population: null,
        methods: null,
        results: null,
        limitations: null
      },
      attachmentVersionId: coverage === 'abstract' ? undefined : attachmentVersionId,
      mindMap,
      ...(sharedSections.length > 0 ? { sharedSections } : {})
    })
    if (overview.success)
      shared.set(language, { overview: overview.data, updatedAt: view.updated_at })
  }
  return [...shared.values()]
}
