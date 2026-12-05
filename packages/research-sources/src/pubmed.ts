import { DOMParser } from '@xmldom/xmldom'
import { z } from 'zod'
import { ResearchSourceError, withSourceErrors } from './errors'

/** The caller owns HTTP policy, credentials, cancellation and the request deadline. */
export interface PubmedTransport {
  fetchJson(url: string): Promise<unknown>
  fetchText(url: string): Promise<string>
  signal?: AbortSignal
}

export interface PubmedCredentials {
  readonly ncbiEmail?: string
  readonly ncbiApiKey?: string
}

export interface PubmedSearchOptions {
  query: string
  maxResults?: number
  offset?: number
  sort?: 'relevance' | 'pub_date' | 'author' | 'journal_name' | 'title'
  dateFrom?: string
  dateTo?: string
  dateType?: 'pdat' | 'edat' | 'mdat'
}

export interface PubmedSearchResult {
  pmids: string[]
  total_count: number
  returned_count: number
  query: string
  query_translation: string | null
  has_more: boolean
  unmatched_terms?: string[]
}

const EUTILS = 'https://eutils.ncbi.nlm.nih.gov/entrez/eutils'
export const PUBMED_TOOL_ID = 'open-science'
export const PUBMED_SEARCH_ACCESSIBLE_LIMIT = 9_999
type Json = Record<string, unknown>

// Builds the NCBI E-utilities etiquette query suffix; empty when unset.
export function pubmedNcbiEtiquette(credentials: PubmedCredentials): string {
  const parts: string[] = []
  if (credentials.ncbiEmail) parts.push(`email=${encodeURIComponent(credentials.ncbiEmail)}`)
  if (credentials.ncbiApiKey) parts.push(`api_key=${encodeURIComponent(credentials.ncbiApiKey)}`)
  return parts.length ? `&${parts.join('&')}` : ''
}

export const pubmedEutilsUrl = (
  credentials: PubmedCredentials,
  endpoint: string,
  params: string
): string =>
  `${EUTILS}/${endpoint}?${params}&tool=${PUBMED_TOOL_ID}${pubmedNcbiEtiquette(credentials)}`

// Public sort options mapped to ESearch values.
const SORT_MAP: Record<string, string> = {
  relevance: 'relevance',
  pub_date: 'pub_date',
  author: 'Author',
  journal_name: 'JournalName',
  title: 'title'
}

// Month abbreviation -> two-digit number for publication_date normalization.
const MONTHS: Record<string, string> = {
  Jan: '01',
  Feb: '02',
  Mar: '03',
  Apr: '04',
  May: '05',
  Jun: '06',
  Jul: '07',
  Aug: '08',
  Sep: '09',
  Oct: '10',
  Nov: '11',
  Dec: '12'
}

const esearchResultSchema = z.object({
  count: z.string().regex(/^\d+$/u).transform(Number).pipe(z.number().int().nonnegative().safe()),
  idlist: z.array(z.string().regex(/^\d+$/u)),
  querytranslation: z.string().optional(),
  errorlist: z
    .object({
      phrasesnotfound: z.array(z.string()).optional(),
      fieldsnotfound: z.array(z.string()).optional()
    })
    .optional(),
  warninglist: z
    .object({
      quotedphrasesnotfound: z.array(z.string()).optional(),
      phrasesignored: z.array(z.string()).optional()
    })
    .optional()
})

const hasErrorContent = (value: unknown): boolean => {
  if (Array.isArray(value)) return value.some(hasErrorContent)
  if (value && typeof value === 'object') return Object.values(value).some(hasErrorContent)
  return value !== undefined && value !== null && value !== ''
}

const parseSearchResult = (payload: unknown): z.infer<typeof esearchResultSchema> => {
  const envelope = payload && typeof payload === 'object' ? (payload as Json) : undefined
  const result = envelope?.esearchresult
  const nested = result && typeof result === 'object' ? (result as Json) : undefined
  const diagnostics = nested?.errorlist
  const otherErrors =
    diagnostics && typeof diagnostics === 'object' && !Array.isArray(diagnostics)
      ? Object.fromEntries(
          Object.entries(diagnostics).filter(
            ([key]) => key !== 'phrasesnotfound' && key !== 'fieldsnotfound'
          )
        )
      : diagnostics
  if (
    [
      envelope?.error,
      envelope?.ERROR,
      envelope?.errorlist,
      nested?.error,
      nested?.ERROR,
      otherErrors
    ].some(hasErrorContent)
  ) {
    const rateLimited = /rate.?limit|too many requests/iu.test(JSON.stringify(envelope))
    throw new ResearchSourceError(
      'pubmed',
      rateLimited ? 'rate_limited' : 'upstream_error',
      'PubMed ESearch returned an error response.'
    )
  }
  const parsed = esearchResultSchema.safeParse(result)
  if (!parsed.success)
    throw new ResearchSourceError(
      'pubmed',
      'invalid_response',
      'PubMed ESearch returned an invalid search result.'
    )
  return parsed.data
}

// ── XML helpers (namespace-agnostic: match on localName) ────────────────────
const parseXml = (xml: string): Element => {
  let invalid = false
  const doc = new DOMParser({
    errorHandler: {
      warning: () => {
        invalid = true
      },
      error: () => {
        invalid = true
      },
      fatalError: () => {
        invalid = true
      }
    }
  }).parseFromString(xml, 'text/xml')
  const root = doc.documentElement as unknown as Element | null
  if (invalid || !root || root.localName !== 'PubmedArticleSet')
    throw new ResearchSourceError(
      'pubmed',
      'invalid_response',
      'PubMed EFetch returned invalid article XML.'
    )
  if (childEls(root, 'ERROR').length)
    throw new ResearchSourceError(
      'pubmed',
      'upstream_error',
      'PubMed EFetch returned an error response.'
    )
  return root
}

const childEls = (el: Element | null, tag: string): Element[] =>
  el
    ? Array.from(el.childNodes).filter(
        (n): n is Element => n.nodeType === 1 && (n as Element).localName === tag
      )
    : []

const firstChild = (el: Element | null, tag: string): Element | null => childEls(el, tag)[0] ?? null

// Walk a slash path of direct children, expanding at each level; returns all leaf elements.
const pathAll = (el: Element | null, path: string[]): Element[] => {
  let level: Element[] = el ? [el] : []
  for (const tag of path) {
    const next: Element[] = []
    for (const e of level) next.push(...childEls(e, tag))
    level = next
  }
  return level
}

const pathFirst = (el: Element | null, path: string[]): Element | null =>
  pathAll(el, path)[0] ?? null

// Flattened, trimmed text content of an element (itertext equivalent); null when empty.
const text = (el: Element | null): string | null => {
  if (!el) return null
  const t = (el.textContent ?? '').trim()
  return t || null
}

// ── get_article_metadata: <PubmedArticle> -> rich record (marshal.article_from_xml) ─────────────
const articleFromXml = (articleEl: Element): Json => {
  // Identifiers from PubmedData/ArticleIdList/ArticleId (pubmed -> pmid), fall back to MedlineCitation.
  const ids: Record<string, string> = {}
  for (const aid of pathAll(articleEl, ['PubmedData', 'ArticleIdList', 'ArticleId'])) {
    const idt = aid.getAttribute('IdType') ?? ''
    const val = (aid.textContent ?? '').trim()
    if (val && (idt === 'pubmed' || idt === 'pmc' || idt === 'doi')) {
      ids[idt === 'pubmed' ? 'pmid' : idt] = val
    }
  }
  const identifiers: Record<string, string> = {}
  if (ids.pmid) identifiers.pmid = ids.pmid
  else {
    const pmid = text(pathFirst(articleEl, ['MedlineCitation', 'PMID']))
    if (pmid) identifiers.pmid = pmid
  }
  if (ids.pmc) identifiers.pmc = ids.pmc
  if (ids.doi) identifiers.doi = ids.doi

  const art = pathFirst(articleEl, ['MedlineCitation', 'Article'])
  const journal = {
    title: text(pathFirst(articleEl, ['MedlineCitation', 'Article', 'Journal', 'Title'])),
    iso_abbreviation: text(
      pathFirst(articleEl, ['MedlineCitation', 'Article', 'Journal', 'ISOAbbreviation'])
    )
  }

  // Authors: collective name wins; otherwise last/fore/initials plus affiliations.
  const authors: Json[] = []
  for (const au of pathAll(articleEl, ['MedlineCitation', 'Article', 'AuthorList', 'Author'])) {
    const a: Json = {}
    const last = text(firstChild(au, 'LastName'))
    const fore = text(firstChild(au, 'ForeName'))
    const initials = text(firstChild(au, 'Initials'))
    const collective = text(firstChild(au, 'CollectiveName'))
    if (collective) a.collective_name = collective
    else {
      if (last) a.last_name = last
      if (fore) a.fore_name = fore
      if (initials) a.initials = initials
    }
    a.affiliations = pathAll(au, ['AffiliationInfo', 'Affiliation'])
      .map(text)
      .filter((t): t is string => Boolean(t))
    authors.push(a)
  }

  // Publication date from JournalIssue/PubDate, else the first ArticleDate.
  let pd = pathFirst(articleEl, [
    'MedlineCitation',
    'Article',
    'Journal',
    'JournalIssue',
    'PubDate'
  ])
  if (!pd) pd = (articleEl.getElementsByTagName('ArticleDate')[0] as Element) ?? null
  const pubDate: Record<string, string> = {}
  if (pd) {
    const y = text(firstChild(pd, 'Year'))
    const m = text(firstChild(pd, 'Month'))
    const d = text(firstChild(pd, 'Day'))
    const medlineDate = text(firstChild(pd, 'MedlineDate'))
    if (medlineDate) {
      pubDate.medline_date = medlineDate
      const years = new Set(medlineDate.match(/\b\d{4}\b/gu))
      if (years.size === 1) pubDate.year = [...years][0]
    }
    if (y) pubDate.year = y
    if (m) pubDate.month = MONTHS[m] ?? (/^\d+$/.test(m) ? m.padStart(2, '0') : m)
    if (d) pubDate.day = d.padStart(2, '0')
  }

  const meshTerms = pathAll(articleEl, ['MedlineCitation', 'MeshHeadingList', 'MeshHeading'])
    .map((mh) => text(firstChild(mh, 'DescriptorName')))
    .filter((t): t is string => Boolean(t))
  const articleTypes = pathAll(articleEl, [
    'MedlineCitation',
    'Article',
    'PublicationTypeList',
    'PublicationType'
  ])
    .map(text)
    .filter((t): t is string => Boolean(t))
  const language = text(pathFirst(articleEl, ['MedlineCitation', 'Article', 'Language']))

  const citation: Record<string, string> = {}
  const vol = text(
    pathFirst(articleEl, ['MedlineCitation', 'Article', 'Journal', 'JournalIssue', 'Volume'])
  )
  const iss = text(
    pathFirst(articleEl, ['MedlineCitation', 'Article', 'Journal', 'JournalIssue', 'Issue'])
  )
  const pages = text(
    pathFirst(articleEl, ['MedlineCitation', 'Article', 'Pagination', 'MedlinePgn'])
  )
  if (vol !== null) citation.volume = vol
  if (iss !== null) citation.issue = iss
  if (pages !== null) citation.pages = pages

  // Abstract: multi-paragraph blocks join with newline; a single block is its own text.
  const absEl = pathFirst(articleEl, ['MedlineCitation', 'Article', 'Abstract'])
  let abstract: string | null = null
  if (absEl) {
    const parts = pathAll(articleEl, ['MedlineCitation', 'Article', 'Abstract', 'AbstractText'])
      .map(text)
      .filter((t): t is string => Boolean(t))
    abstract =
      parts.length > 1
        ? parts.join('\n')
        : text(pathFirst(articleEl, ['MedlineCitation', 'Article', 'Abstract', 'AbstractText']))
  }

  const record: Json = {
    identifiers,
    title: art ? text(pathFirst(articleEl, ['MedlineCitation', 'Article', 'ArticleTitle'])) : null,
    abstract
  }
  if (identifiers.doi) record.doi = identifiers.doi
  record.journal = journal
  record.authors = authors
  record.publication_date = pubDate
  record.mesh_terms = meshTerms
  record.article_types = articleTypes
  record.language = language
  record.citation = citation
  return record
}

// Split a PubmedArticleSet into per-PMID <PubmedArticle> elements keyed by PMID.
const articlesByPmid = (root: Element): Record<string, Element> => {
  const out: Record<string, Element> = {}
  for (const child of childEls(root, 'PubmedArticle')) {
    const pmid = (child.getElementsByTagName('PMID')[0]?.textContent ?? '').trim()
    if (pmid) out[pmid] = child
  }
  return out
}

async function searchArticles(
  transport: PubmedTransport,
  options: PubmedSearchOptions,
  credentials: PubmedCredentials
): Promise<PubmedSearchResult> {
  const { query, offset: retstart = 0, maxResults: requestedSize = 20 } = options
  if (
    !Number.isSafeInteger(retstart) ||
    retstart < 0 ||
    retstart >= PUBMED_SEARCH_ACCESSIBLE_LIMIT ||
    !Number.isSafeInteger(requestedSize) ||
    requestedSize < 0
  ) {
    throw new ResearchSourceError('pubmed', 'invalid_request')
  }
  const maxResults = Math.min(requestedSize, PUBMED_SEARCH_ACCESSIBLE_LIMIT - retstart)
  const params = new URLSearchParams({
    db: 'pubmed',
    term: query,
    retmode: 'json',
    retstart: String(retstart),
    retmax: String(maxResults)
  })
  if (options.dateFrom || options.dateTo) params.set('datetype', String(options.dateType ?? 'pdat'))
  if (options.dateFrom) params.set('mindate', String(options.dateFrom))
  if (options.dateTo) params.set('maxdate', String(options.dateTo))
  if (options.sort) params.set('sort', SORT_MAP[String(options.sort)] ?? String(options.sort))
  const res = parseSearchResult(
    await transport.fetchJson(pubmedEutilsUrl(credentials, 'esearch.fcgi', params.toString()))
  )
  const window = res.idlist.slice(0, maxResults)
  const count = res.count
  const unmatchedTerms = [
    ...new Set(
      [
        ...(res.errorlist?.phrasesnotfound ?? []),
        ...(res.errorlist?.fieldsnotfound ?? []),
        ...(res.warninglist?.quotedphrasesnotfound ?? []),
        ...(res.warninglist?.phrasesignored ?? [])
      ]
        .map((term) => term.trim())
        .filter(Boolean)
    )
  ]
  return {
    pmids: window,
    total_count: count,
    returned_count: window.length,
    query,
    query_translation: res.querytranslation ?? null,
    has_more:
      window.length > 0 &&
      retstart + window.length < Math.min(count, PUBMED_SEARCH_ACCESSIBLE_LIMIT),
    ...(unmatchedTerms.length > 0 ? { unmatched_terms: unmatchedTerms } : {})
  }
}

async function articleMetadata(
  transport: PubmedTransport,
  options: { pmids: readonly string[] },
  credentials: PubmedCredentials
): Promise<{ articles: Json[]; count: number; unsupportedBookPmids?: string[] }> {
  const pmids = options.pmids
  if (pmids.length === 0) return { articles: [], count: 0 }
  const url = pubmedEutilsUrl(
    credentials,
    'efetch.fcgi',
    `db=pubmed&retmode=xml&id=${encodeURIComponent(pmids.join(','))}`
  )
  const root = parseXml(await transport.fetchText(url))
  const byPmid = articlesByPmid(root)
  // Book and chapter records use a different metadata shape and cannot be imported as articles.
  const bookPmids = new Set(
    childEls(root, 'PubmedBookArticle')
      .map((book) => text(pathFirst(book, ['BookDocument', 'PMID'])))
      .filter((pmid): pmid is string => pmid !== null && /^\d+$/u.test(pmid))
  )
  const unsupportedBookPmids = [...new Set(pmids)].filter(
    (pmid) => bookPmids.has(pmid) && !byPmid[pmid]
  )
  const articles = pmids.filter((p) => byPmid[p]).map((p) => articleFromXml(byPmid[p]))
  return {
    articles,
    count: articles.length,
    ...(unsupportedBookPmids.length ? { unsupportedBookPmids } : {})
  }
}

/** Each invocation receives only the credentials belonging to this source. */
export function searchPubmedArticles(
  transport: PubmedTransport,
  options: PubmedSearchOptions,
  credentials: PubmedCredentials = {}
): Promise<PubmedSearchResult> {
  return withSourceErrors(
    'pubmed',
    () => searchArticles(transport, options, credentials),
    transport.signal
  )
}

export function getPubmedArticleMetadata(
  transport: PubmedTransport,
  options: { pmids: readonly string[] },
  credentials: PubmedCredentials = {}
): Promise<{ articles: Json[]; count: number; unsupportedBookPmids?: string[] }> {
  return withSourceErrors(
    'pubmed',
    () => articleMetadata(transport, options, credentials),
    transport.signal
  )
}

const optionalText = z.string().nullable().optional()
export const pubmedArticleSchema = z.object({
  identifiers: z.object({ pmid: z.string().regex(/^\d+$/u), doi: optionalText, pmc: optionalText }),
  title: z.string().trim().min(1),
  abstract: optionalText,
  journal: z.object({ title: optionalText, iso_abbreviation: optionalText }).optional(),
  authors: z
    .array(
      z.object({
        collective_name: optionalText,
        last_name: optionalText,
        fore_name: optionalText,
        initials: optionalText
      })
    )
    .optional(),
  publication_date: z
    .object({
      year: optionalText,
      month: optionalText,
      day: optionalText,
      medline_date: optionalText
    })
    .optional(),
  article_types: z.array(z.string()).optional(),
  language: optionalText,
  citation: z.object({ volume: optionalText, issue: optionalText, pages: optionalText }).optional()
})
export type PubmedArticle = z.infer<typeof pubmedArticleSchema>

export interface PubmedSearchProvider {
  searchArticles(
    args: { query: string; offset: number; maxResults: number },
    signal?: AbortSignal
  ): Promise<unknown>
  getArticleMetadata(args: { pmids: string[] }, signal?: AbortSignal): Promise<unknown>
}

export interface PubmedSourceSearchResult {
  query: string
  total: number
  searchableTotal: number
  offset: number
  nextOffset: number | null
  unmatchedTerms?: string[]
  articles: PubmedArticle[]
  omittedPmids: string[]
  unsupportedBookPmids?: string[]
}

const sourceSearchOptionsSchema = z.object({
  query: z.string().trim().min(1),
  offset: z
    .number()
    .int()
    .min(0)
    .max(PUBMED_SEARCH_ACCESSIBLE_LIMIT - 1)
    .optional(),
  limit: z.number().int().min(1).max(50).optional()
})
const pageSchema = z.object({
  pmids: z.array(z.string().regex(/^\d+$/u)).max(50),
  total_count: z.number().int().nonnegative().safe(),
  returned_count: z.number().int().nonnegative(),
  has_more: z.boolean(),
  unmatched_terms: z.array(z.string().trim().min(1)).optional()
})

/** Search and hydrate one bounded page. Provider permission failures remain caller-owned. */
export async function searchPubmedSource(
  provider: PubmedSearchProvider,
  options: { query: string; offset?: number; limit?: number },
  signal?: AbortSignal
): Promise<PubmedSourceSearchResult> {
  signal?.throwIfAborted()
  const request = sourceSearchOptionsSchema.safeParse(options)
  if (!request.success) throw new ResearchSourceError('pubmed', 'invalid_request')
  const { query, offset = 0, limit: requestedLimit = 20 } = request.data
  const limit = Math.min(requestedLimit, PUBMED_SEARCH_ACCESSIBLE_LIMIT - offset)
  const rawPage = await provider.searchArticles({ query, offset, maxResults: limit }, signal)
  signal?.throwIfAborted()
  const parsed = pageSchema.safeParse(rawPage)
  if (!parsed.success) throw new ResearchSourceError('pubmed', 'invalid_response')
  const page = parsed.data
  const searchableTotal = Math.min(page.total_count, PUBMED_SEARCH_ACCESSIBLE_LIMIT)
  if (
    page.returned_count !== page.pmids.length ||
    page.pmids.length > limit ||
    page.pmids.length > Math.max(0, searchableTotal - offset) ||
    (page.pmids.length === 0 && offset < searchableTotal)
  ) {
    throw new ResearchSourceError(
      'pubmed',
      'invalid_response',
      'PubMed returned an inconsistent search page.'
    )
  }
  const pmids = [...new Set(page.pmids)]
  const byPmid = new Map<string, PubmedArticle>()
  let unsupportedBookPmids: string[] = []
  if (pmids.length > 0) {
    const rawMetadata = await provider.getArticleMetadata({ pmids }, signal)
    signal?.throwIfAborted()
    const metadata = z
      .object({
        articles: z.array(z.unknown()).max(50),
        unsupportedBookPmids: z.array(z.string().regex(/^\d+$/u)).max(50).optional()
      })
      .safeParse(rawMetadata)
    if (!metadata.success) throw new ResearchSourceError('pubmed', 'invalid_response')
    const expected = new Set(pmids)
    for (const raw of metadata.data.articles) {
      const article = pubmedArticleSchema.safeParse(raw)
      if (
        article.success &&
        expected.has(article.data.identifiers.pmid) &&
        !byPmid.has(article.data.identifiers.pmid)
      ) {
        byPmid.set(article.data.identifiers.pmid, article.data)
      }
    }
    const books = new Set(metadata.data.unsupportedBookPmids)
    unsupportedBookPmids = pmids.filter((pmid) => books.has(pmid) && !byPmid.has(pmid))
  }
  const consumed = offset + page.pmids.length
  return {
    query,
    total: page.total_count,
    searchableTotal,
    offset,
    nextOffset: consumed < searchableTotal && page.pmids.length > 0 ? consumed : null,
    ...(page.unmatched_terms?.length ? { unmatchedTerms: page.unmatched_terms } : {}),
    articles: pmids.flatMap((pmid) => (byPmid.has(pmid) ? [byPmid.get(pmid)!] : [])),
    omittedPmids: pmids.filter((pmid) => !byPmid.has(pmid)),
    ...(unsupportedBookPmids.length ? { unsupportedBookPmids } : {})
  }
}
