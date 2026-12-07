import { describe, expect, it, vi } from 'vitest'
import { ResearchSourceError } from './errors'
import {
  getPubmedArticleMetadata,
  searchPubmedArticles,
  searchPubmedSource,
  type PubmedTransport
} from './pubmed'

const credentials = { ncbiEmail: 'reader@example.org', ncbiApiKey: 'key&value' }

const transport = (payload: unknown, xml = '<PubmedArticleSet/>'): PubmedTransport => ({
  fetchJson: vi.fn().mockResolvedValue(payload),
  fetchText: vi.fn().mockResolvedValue(xml)
})

const article = (pmid: string, title: string): string => `<PubmedArticle>
  <MedlineCitation><PMID>${pmid}</PMID><Article>
    <ArticleTitle>${title}</ArticleTitle>
    <Journal><Title>Example journal</Title><ISOAbbreviation>Ex J</ISOAbbreviation>
      <JournalIssue><Volume>12</Volume><Issue>3</Issue><PubDate><Year>2025</Year><Month>Nov</Month><Day>7</Day></PubDate></JournalIssue>
    </Journal>
    <Abstract><AbstractText>First paragraph.</AbstractText><AbstractText>Second paragraph.</AbstractText></Abstract>
    <AuthorList><Author><LastName>Smith</LastName><ForeName>Alex</ForeName><Initials>A</Initials>
      <AffiliationInfo><Affiliation>Example institute</Affiliation></AffiliationInfo>
    </Author></AuthorList><Pagination><MedlinePgn>1-8</MedlinePgn></Pagination>
    <Language>eng</Language><PublicationTypeList><PublicationType>Journal Article</PublicationType></PublicationTypeList>
  </Article><MeshHeadingList><MeshHeading><DescriptorName>Genes</DescriptorName></MeshHeading></MeshHeadingList></MedlineCitation>
  <PubmedData><ArticleIdList><ArticleId IdType="pubmed">${pmid}</ArticleId><ArticleId IdType="doi">10.1000/${pmid}</ArticleId></ArticleIdList></PubmedData>
</PubmedArticle>`

describe('PubMed data access without Connector dispatch', () => {
  it('constructs official ESearch requests with typed options and normalizes diagnostics', async () => {
    const http = transport({
      esearchresult: {
        count: '15',
        idlist: ['3', '4'],
        querytranslation: 'gene[Title]',
        errorlist: { phrasesnotfound: [' missing '] },
        warninglist: { phrasesignored: ['missing', 'extra'] }
      }
    })
    const result = await searchPubmedArticles(
      http,
      {
        query: 'gene[Title]',
        offset: 2,
        maxResults: 2,
        sort: 'journal_name',
        dateFrom: '2020',
        dateTo: '2025/11',
        dateType: 'edat'
      },
      credentials
    )
    const requested = new URL(vi.mocked(http.fetchJson).mock.calls[0][0])
    expect(requested.origin + requested.pathname).toBe(
      'https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esearch.fcgi'
    )
    expect(Object.fromEntries(requested.searchParams)).toEqual({
      db: 'pubmed',
      term: 'gene[Title]',
      retmode: 'json',
      retstart: '2',
      retmax: '2',
      sort: 'JournalName',
      datetype: 'edat',
      mindate: '2020',
      maxdate: '2025/11',
      tool: 'open-science',
      email: 'reader@example.org',
      api_key: 'key&value'
    })
    expect(result).toEqual({
      pmids: ['3', '4'],
      total_count: 15,
      returned_count: 2,
      query: 'gene[Title]',
      query_translation: 'gene[Title]',
      has_more: true,
      unmatched_terms: ['missing', 'extra']
    })
  })

  it.each([
    { offset: 10000 },
    { offset: 9999 },
    { offset: -1 },
    { offset: 0.5 },
    { maxResults: -1 },
    { maxResults: 0.5 },
    { maxResults: Infinity }
  ])('rejects invalid pagination before networking: %j', async (pagination) => {
    const http = transport({ esearchresult: { count: '0', idlist: [] } })
    await expect(
      searchPubmedArticles(http, { query: 'sleep', ...pagination })
    ).rejects.toMatchObject({
      source: 'pubmed',
      code: 'invalid_request'
    })
    expect(http.fetchJson).not.toHaveBeenCalled()
    expect(http.fetchText).not.toHaveBeenCalled()
  })

  it('returns empty metadata without networking for an empty PMID list', async () => {
    const http = transport({})
    await expect(getPubmedArticleMetadata(http, { pmids: [] })).resolves.toEqual({
      articles: [],
      count: 0
    })
    expect(http.fetchJson).not.toHaveBeenCalled()
    expect(http.fetchText).not.toHaveBeenCalled()
  })

  it('caps requests and continuation at the PubMed accessible search boundary', async () => {
    const http = transport({ esearchresult: { count: '20000', idlist: ['9999', '10000'] } })
    expect(
      await searchPubmedArticles(http, { query: 'gene', offset: 9998, maxResults: 20 })
    ).toMatchObject({
      pmids: ['9999'],
      returned_count: 1,
      has_more: false
    })
    expect(new URL(vi.mocked(http.fetchJson).mock.calls[0][0]).searchParams.get('retmax')).toBe('1')
  })

  it.each([
    { error: 'rate limit' },
    { esearchresult: { count: '0', idlist: [], errorlist: { fatal: ['upstream unavailable'] } } },
    { esearchresult: { count: 'invalid', idlist: [] } }
  ])(
    'rejects invalid ESearch payloads rather than inventing an empty page: %j',
    async (payload) => {
      await expect(searchPubmedArticles(transport(payload), { query: 'gene' })).rejects.toThrow(
        'PubMed ESearch returned'
      )
    }
  )

  it('keeps a nonempty abstract paragraph following an empty section', async () => {
    const xml = article('1', 'Example').replace('First paragraph.', '')
    const http = transport(null, `<PubmedArticleSet>${xml}</PubmedArticleSet>`)
    const result = await getPubmedArticleMetadata(http, { pmids: ['1'] })
    expect(result.articles[0].abstract).toBe('Second paragraph.')
  })

  it('parses rich metadata, preserves requested order and omits absent PubMed records', async () => {
    const http = transport(
      null,
      `<PubmedArticleSet>${article('1', 'First <i>article</i>')}${article('2', 'Second article')}</PubmedArticleSet>`
    )
    const result = await getPubmedArticleMetadata(
      http,
      { pmids: ['2', 'absent', '1'] },
      credentials
    )
    expect(result.count).toBe(2)
    expect(result.articles.map((record) => record.identifiers)).toEqual([
      { pmid: '2', doi: '10.1000/2' },
      { pmid: '1', doi: '10.1000/1' }
    ])
    expect(result.articles[1]).toEqual({
      identifiers: { pmid: '1', doi: '10.1000/1' },
      title: 'First article',
      abstract: 'First paragraph.\nSecond paragraph.',
      doi: '10.1000/1',
      journal: { title: 'Example journal', iso_abbreviation: 'Ex J' },
      authors: [
        {
          last_name: 'Smith',
          fore_name: 'Alex',
          initials: 'A',
          affiliations: ['Example institute']
        }
      ],
      publication_date: { year: '2025', month: '11', day: '07' },
      mesh_terms: ['Genes'],
      article_types: ['Journal Article'],
      language: 'eng',
      citation: { volume: '12', issue: '3', pages: '1-8' }
    })
    const requested = new URL(vi.mocked(http.fetchText).mock.calls[0][0])
    expect(requested.pathname.endsWith('/efetch.fcgi')).toBe(true)
    expect(requested.searchParams.get('id')).toBe('2,absent,1')
    expect(requested.searchParams.get('email')).toBe('reader@example.org')
    expect(result).not.toHaveProperty('important_legal_notice')
    expect(result).not.toHaveProperty('unsupportedBookPmids')
  })

  it('identifies requested book and chapter PMIDs without treating missing or referenced PMIDs as books', async () => {
    const http = transport(
      null,
      `<PubmedArticleSet>${article('1', 'Journal article')}
      <PubmedBookArticle><BookDocument><PMID>2</PMID>
        <Sections><Section><ReferenceList><Reference><PMID>3</PMID></Reference></ReferenceList></Section></Sections>
      </BookDocument></PubmedBookArticle>
      <PubmedBookArticle><BookDocument><PMID>4</PMID></BookDocument></PubmedBookArticle>
      <PubmedBookArticle><BookDocument><PMID>999</PMID></BookDocument></PubmedBookArticle>
      </PubmedArticleSet>`
    )
    const result = await getPubmedArticleMetadata(http, { pmids: ['4', '1', '2', '3', '4'] })
    expect(result.articles.map((record) => record.identifiers)).toEqual([
      { pmid: '1', doi: '10.1000/1' }
    ])
    expect(result.count).toBe(1)
    expect(result.unsupportedBookPmids).toEqual(['4', '2'])
  })

  it('preserves transport cancellation identity for both operations', async () => {
    const http = transport(null)
    const cancellation = new DOMException('cancelled', 'AbortError')
    vi.mocked(http.fetchJson).mockRejectedValue(cancellation)
    vi.mocked(http.fetchText).mockRejectedValue(cancellation)
    await expect(searchPubmedArticles(http, { query: 'gene' })).rejects.toBe(cancellation)
    await expect(getPubmedArticleMetadata(http, { pmids: ['1'] })).rejects.toBe(cancellation)
  })
})

describe('PubMed source page aggregation', () => {
  const page = (
    pmids: string[],
    total = pmids.length
  ): { pmids: string[]; total_count: number; returned_count: number; has_more: boolean } => ({
    pmids,
    total_count: total,
    returned_count: pmids.length,
    has_more: false
  })
  const record = (
    pmid: string,
    title = `Paper ${pmid}`
  ): { identifiers: { pmid: string }; title: string } => ({ identifiers: { pmid }, title })

  it('orders and deduplicates searched PMIDs, omits unusable metadata and advances by the raw page', async () => {
    const provider = {
      searchArticles: vi.fn().mockResolvedValue({
        ...page(['2', '1', '3', '2', '4'], 10),
        unmatched_terms: ['missing']
      }),
      getArticleMetadata: vi.fn().mockResolvedValue({
        articles: [
          record('1'),
          record('2'),
          record('2', 'duplicate'),
          record('3', ''),
          record('999')
        ]
      })
    }
    const result = await searchPubmedSource(provider, { query: ' gene ' })
    expect(provider.getArticleMetadata).toHaveBeenCalledWith(
      { pmids: ['2', '1', '3', '4'] },
      undefined
    )
    expect(result).toMatchObject({
      query: 'gene',
      total: 10,
      nextOffset: 5,
      omittedPmids: ['3', '4'],
      unmatchedTerms: ['missing']
    })
    expect(result.articles.map((entry) => entry.title)).toEqual(['Paper 2', 'Paper 1'])
    expect(result).not.toHaveProperty('unsupportedBookPmids')
  })

  it('reports only omitted page PMIDs as unsupported books in search order', async () => {
    const provider = {
      searchArticles: vi.fn().mockResolvedValue(page(['4', '1', '2', '3', '4'], 10)),
      getArticleMetadata: vi.fn().mockResolvedValue({
        articles: [record('1')],
        unsupportedBookPmids: ['2', '999', '1', '4', '2']
      })
    }
    const result = await searchPubmedSource(provider, { query: 'gene' })
    expect(result.articles.map((entry) => entry.identifiers.pmid)).toEqual(['1'])
    expect(result.omittedPmids).toEqual(['4', '2', '3'])
    expect(result.unsupportedBookPmids).toEqual(['4', '2'])
    expect(result.nextOffset).toBe(5)
  })

  it('caps the final page at the accessible boundary even with a larger upstream total', async () => {
    const provider = {
      searchArticles: vi.fn().mockResolvedValue(page(['42'], 20_000)),
      getArticleMetadata: vi.fn().mockResolvedValue({ articles: [record('42')] })
    }
    expect(
      await searchPubmedSource(provider, { query: 'gene', offset: 9998, limit: 50 })
    ).toMatchObject({
      total: 20_000,
      searchableTotal: 9999,
      nextOffset: null
    })
    expect(provider.searchArticles).toHaveBeenCalledWith(
      { query: 'gene', offset: 9998, maxResults: 1 },
      undefined
    )
  })

  it.each([page(['1', '1'], 1), { ...page(['1']), returned_count: 2 }, page([], 5)])(
    'rejects inconsistent raw pages before hydration: %j',
    async (payload) => {
      const provider = {
        searchArticles: vi.fn().mockResolvedValue(payload),
        getArticleMetadata: vi.fn()
      }
      await expect(searchPubmedSource(provider, { query: 'gene' })).rejects.toMatchObject({
        code: 'invalid_response'
      })
      expect(provider.getArticleMetadata).not.toHaveBeenCalled()
    }
  )

  it('preserves a provider permission error verbatim, including a metadata revocation', async () => {
    const denied = Object.assign(new Error('tool blocked by policy'), { category: 'denied' })
    const provider = {
      searchArticles: vi.fn().mockRejectedValue(denied),
      getArticleMetadata: vi.fn()
    }
    await expect(searchPubmedSource(provider, { query: 'gene' })).rejects.toBe(denied)
    provider.searchArticles.mockResolvedValue(page(['1']))
    provider.getArticleMetadata.mockRejectedValue(denied)
    await expect(searchPubmedSource(provider, { query: 'gene' })).rejects.toBe(denied)
  })

  it('preserves cancellation between search and hydration', async () => {
    const controller = new AbortController()
    const cancelled = new Error('cancelled')
    const provider = {
      searchArticles: vi.fn(async () => {
        controller.abort(cancelled)
        return page(['1'])
      }),
      getArticleMetadata: vi.fn()
    }
    await expect(searchPubmedSource(provider, { query: 'gene' }, controller.signal)).rejects.toBe(
      cancelled
    )
    expect(provider.getArticleMetadata).not.toHaveBeenCalled()
  })
})

describe('PubMed safe source errors', () => {
  it.each([
    '<html>not XML metadata</html>',
    '<PubmedArticleSet><PubmedArticle>',
    '<PubmedArticleSet><ERROR>private upstream error</ERROR></PubmedArticleSet>'
  ])(
    'does not report a successful empty metadata batch for malformed/error XML: %s',
    async (xml) => {
      await expect(
        getPubmedArticleMetadata(transport(null, xml), { pmids: ['1'] })
      ).rejects.toBeInstanceOf(ResearchSourceError)
    }
  )

  it.each([
    [429, 'rate_limited'],
    [503, 'upstream_unavailable'],
    [403, 'upstream_denied']
  ] as const)('classifies HTTP %i without exposing credential URLs', async (status, code) => {
    const http = transport(null)
    vi.mocked(http.fetchJson).mockRejectedValue(
      Object.assign(new Error('https://secret/?api_key=private'), { status })
    )
    await expect(searchPubmedArticles(http, { query: 'gene' })).rejects.toMatchObject({
      source: 'pubmed',
      status,
      code
    })
    await expect(searchPubmedArticles(http, { query: 'gene' })).rejects.not.toThrow('private')
  })

  it('uses only error diagnostics to classify a rate limit', async () => {
    const http = transport({
      esearchresult: {
        ERROR: 'Invalid field',
        querytranslation: 'rate limiting enzymes',
        errorlist: { phrasesnotfound: ['too many requests'] }
      }
    })
    await expect(
      searchPubmedArticles(http, { query: 'rate limiting enzymes' })
    ).rejects.toMatchObject({
      code: 'upstream_error'
    })
  })

  it('classifies an NCBI rate-limit payload separately from an invalid response', async () => {
    await expect(
      searchPubmedArticles(transport({ error: 'API rate limit exceeded' }), { query: 'gene' })
    ).rejects.toMatchObject({ code: 'rate_limited' })
  })
})
