import {
  searchPubmedSource,
  type PubmedArticle,
  type PubmedSearchProvider
} from '@aipoch/research-sources/pubmed'
import { pubmedPublicationItemType } from '@aipoch/literature-citations/exchange'
import {
  literatureItemInputSchema,
  type LiteratureItemInput
} from '@aipoch/literature-library/item'
import {
  literatureSourceSearchRequestSchema,
  type LiteratureSourceSearchRequest,
  type LiteratureSourceSearchResult
} from '../../shared/literature-source-search'

const toItem = (article: PubmedArticle): LiteratureItemInput | undefined => {
  const year = article.publication_date?.year?.trim() ?? ''
  const issuedYear = /^\d{4}$/u.test(year) ? Number(year) : undefined
  const date = article.publication_date
  const creators: LiteratureItemInput['creators'] = []
  for (const author of article.authors ?? []) {
    if (author.collective_name?.trim()) {
      creators.push({
        nameMode: 'organization',
        creatorType: 'author',
        literalName: author.collective_name
      })
    } else if (author.last_name?.trim() || author.fore_name?.trim() || author.initials?.trim()) {
      creators.push({
        nameMode: 'person',
        creatorType: 'author',
        givenName: author.fore_name?.trim() || author.initials?.trim() || '',
        familyName: author.last_name ?? ''
      })
    }
  }
  const identifiers: LiteratureItemInput['identifiers'] = [
    { scheme: 'pmid', value: article.identifiers.pmid, isPrimary: true }
  ]
  if (article.identifiers.doi?.trim())
    identifiers.push({ scheme: 'doi', value: article.identifiers.doi, isPrimary: false })
  if (article.identifiers.pmc?.trim())
    identifiers.push({ scheme: 'pmcid', value: article.identifiers.pmc, isPrimary: false })
  if (article.journal?.issn?.trim())
    identifiers.push({ scheme: 'issn', value: article.journal.issn, isPrimary: false })
  const parsed = literatureItemInputSchema.safeParse({
    itemType: pubmedPublicationItemType(article.article_types ?? []),
    title: article.title,
    abstract: article.abstract ?? '',
    issuedText:
      date?.medline_date ?? [date?.year, date?.month, date?.day].filter(Boolean).join('-'),
    ...(issuedYear !== undefined ? { issuedYear } : {}),
    containerTitle: article.journal?.title ?? '',
    language: article.language ?? '',
    url: `https://pubmed.ncbi.nlm.nih.gov/${article.identifiers.pmid}/`,
    creators,
    identifiers,
    typeFields: Object.fromEntries(
      Object.entries({
        ...article.citation,
        journalAbbreviation: article.journal?.iso_abbreviation?.trim()
      }).filter(([, value]) => value?.trim())
    )
  })
  return parsed.success ? parsed.data : undefined
}

export type { PubmedSearchProvider } from '@aipoch/research-sources/pubmed'

export class LiteratureSourceSearch {
  constructor(private readonly pubmed: PubmedSearchProvider) {}

  async run(
    input: LiteratureSourceSearchRequest,
    signal?: AbortSignal
  ): Promise<LiteratureSourceSearchResult> {
    const request = literatureSourceSearchRequestSchema.parse(input)
    switch (request.source) {
      case 'pubmed':
        return this.searchPubmed(request, signal)
    }
    const unhandled: never = request.source
    throw new Error('Unsupported literature database: ' + unhandled)
  }

  private async searchPubmed(
    request: LiteratureSourceSearchRequest,
    signal?: AbortSignal
  ): Promise<LiteratureSourceSearchResult> {
    const page = await searchPubmedSource(this.pubmed, request, signal)
    const items: LiteratureItemInput[] = []
    const omittedPmids = [...page.omittedPmids]
    for (const article of page.articles) {
      const item = toItem(article)
      if (item) items.push(item)
      else omittedPmids.push(article.identifiers.pmid)
    }
    return {
      source: 'pubmed',
      query: page.query,
      total: page.total,
      searchableTotal: page.searchableTotal,
      offset: page.offset,
      nextOffset: page.nextOffset,
      ...(page.unmatchedTerms ? { unmatchedTerms: page.unmatchedTerms } : {}),
      ...(page.unsupportedBookPmids ? { unsupportedBookPmids: page.unsupportedBookPmids } : {}),
      items,
      omittedPmids
    }
  }
}
