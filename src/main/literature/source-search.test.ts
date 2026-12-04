import { createConnectorRegistry, ParserEngine } from '@aipoch/connector-core'
import { PUBMED_TOOLS } from '@aipoch/connector-builtins/pubmed'
import { LiteratureCitationFormatter } from '@aipoch/literature-citations'
import { expect, it, vi } from 'vitest'
import { LiteratureSourceSearch } from './source-search'
import { connectorPubmedSearchProvider } from '../connectors/pubmed-search-provider'
import { createManualPubmedTransport } from '../composition/research-sources'
import { ConnectorService } from '../connectors/service'
import {
  literatureSourceSearchRequestSchema,
  literatureSourceSearchResultSchema
} from '../../shared/literature-source-search'
import { createApplicationCommandRouter } from '../application-command-router'
import {
  createCallerContext,
  createElectronCallerContext,
  createTaskCallerContext,
  createWebCallerContext
} from '../caller-context'
import { createLiteratureCommandOwner } from './command-owner'
import { ApplicationCallerLeaseRegistry } from '../caller-lifecycle'
import {
  literatureApplicationCommands,
  registerLiteratureApplicationCommands
} from './application-commands'

const page = (
  pmids: string[],
  total = pmids.length
): { pmids: string[]; total_count: number; returned_count: number; has_more: boolean } => ({
  pmids,
  total_count: total,
  returned_count: pmids.length,
  has_more: total > pmids.length
})
const article = (
  pmid: string,
  title = `Paper ${pmid}`
): { identifiers: { pmid: string }; title: string } => ({ identifiers: { pmid }, title })

it.each([
  ['<Year>2024</Year><Month>Jan</Month><Day>2</Day>', '2024-01-02', 2024],
  ['<MedlineDate>1998 Jan-Feb</MedlineDate>', '1998 Jan-Feb', 1998],
  ['<MedlineDate>1998 Dec-1999 Jan</MedlineDate>', '1998 Dec-1999 Jan', undefined]
] as const)(
  'preserves importable PubMed metadata with publication date %s',
  async (dateXml, issuedText, issuedYear) => {
    const fetchImpl = vi.fn<typeof fetch>(async (input) => {
      const url = new URL(String(input))
      if (url.pathname.endsWith('esearch.fcgi')) {
        expect(Object.fromEntries(url.searchParams)).toMatchObject({
          term: 'CRISPR[Title]',
          retstart: '0',
          retmax: '20'
        })
        return Response.json({ esearchresult: { count: '1', idlist: ['123'] } })
      }
      expect(url.searchParams.get('id')).toBe('123')
      return new Response(`<PubmedArticleSet><PubmedArticle>
      <MedlineCitation><PMID>123</PMID><Article><ArticleTitle>Genome editing</ArticleTitle>
      <Abstract><AbstractText>First paragraph.</AbstractText><AbstractText>Second paragraph.</AbstractText></Abstract>
      <Journal><Title>Science Journal</Title><ISOAbbreviation>Sci J</ISOAbbreviation><JournalIssue><PubDate>${dateXml}</PubDate><Volume>10</Volume><Issue>2</Issue></JournalIssue></Journal>
      <Pagination><MedlinePgn>12-19</MedlinePgn></Pagination><Language>eng</Language>
      <AuthorList><Author><ForeName>Ada</ForeName><LastName>Lovelace</LastName></Author><Author><CollectiveName>Research Consortium</CollectiveName></Author></AuthorList>
      <PublicationTypeList><PublicationType>Review</PublicationType></PublicationTypeList>
      </Article></MedlineCitation><PubmedData><ArticleIdList><ArticleId IdType="pubmed">123</ArticleId><ArticleId IdType="doi">10.1000/editing</ArticleId><ArticleId IdType="pmc">PMC456</ArticleId></ArticleIdList></PubmedData>
      </PubmedArticle></PubmedArticleSet>`)
    })
    const connectors = new ConnectorService({
      registry: createConnectorRegistry(PUBMED_TOOLS),
      engine: new ParserEngine({ fetchImpl, retries: 0 }),
      getConnectors: () => ({ enabledIds: [], autoAllowIds: ['pubmed'] }),
      resolveApiKey: () => undefined
    })
    const result = await new LiteratureSourceSearch(connectorPubmedSearchProvider(connectors)).run({
      source: 'pubmed',
      query: ' CRISPR[Title] '
    })
    expect(result).toMatchObject({
      source: 'pubmed',
      query: 'CRISPR[Title]',
      total: 1,
      searchableTotal: 1,
      offset: 0,
      nextOffset: null,
      omittedPmids: []
    })
    expect(result.items[0]).toMatchObject({
      title: 'Genome editing',
      itemType: 'review',
      abstract: 'First paragraph.\nSecond paragraph.',
      issuedText,
      containerTitle: 'Science Journal',
      language: 'eng',
      typeFields: { journalAbbreviation: 'Sci J', volume: '10', issue: '2', pages: '12-19' },
      identifiers: [
        { scheme: 'pmid', value: '123', isPrimary: true },
        { scheme: 'doi', value: '10.1000/editing', isPrimary: false },
        { scheme: 'pmcid', value: 'PMC456', isPrimary: false }
      ],
      creators: [
        { nameMode: 'person', givenName: 'Ada', familyName: 'Lovelace', creatorType: 'author' },
        { nameMode: 'organization', literalName: 'Research Consortium', creatorType: 'author' }
      ]
    })
    expect(result.items[0]?.issuedYear).toBe(issuedYear)
    expect(fetchImpl).toHaveBeenCalledTimes(2)
  }
)

it.each([
  [['Preprint'], 'preprint'],
  [['Journal Article', 'Preprint'], 'preprint'],
  [['Review', 'Preprint'], 'preprint'],
  [[' review '], 'review'],
  [['Journal Article'], 'journalArticle'],
  [[], 'journalArticle']
] as const)('maps PubMed and NBIB publication types consistently: %j', async (types, expected) => {
  const call = vi
    .fn()
    .mockResolvedValueOnce(page(['123']))
    .mockResolvedValueOnce({ articles: [{ ...article('123'), article_types: types }] })
  const result = await new LiteratureSourceSearch(connectorPubmedSearchProvider({ call })).run({
    source: 'pubmed',
    query: 'test'
  })
  const nbib = await new LiteratureCitationFormatter().parseReferences(
    `PMID- 123\nTI  - Paper 123\n${types.map((type) => `PT  - ${type}`).join('\n')}\n`
  )
  expect(nbib.errors).toEqual([])
  expect(nbib.items[0]?.itemType).toBe(expected)
  expect(result.items[0]?.itemType).toBe(expected)
})

it.each([
  { error: 'API rate limit exceeded' },
  { esearchresult: { ERROR: 'Invalid query' } },
  {},
  { esearchresult: { count: '0' } }
])('propagates ESearch failures through the actual connector service: %j', async (payload) => {
  const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json(payload))
  const connectors = new ConnectorService({
    registry: createConnectorRegistry(PUBMED_TOOLS),
    engine: new ParserEngine({ fetchImpl, retries: 0 }),
    getConnectors: () => ({ enabledIds: [], autoAllowIds: ['pubmed'] }),
    resolveApiKey: () => undefined
  })
  await expect(
    new LiteratureSourceSearch(connectorPubmedSearchProvider(connectors)).run({
      source: 'pubmed',
      query: 'test'
    })
  ).rejects.toThrow(/ESearch/)
  expect(fetchImpl).toHaveBeenCalledTimes(1)
})

it('returns valid zero matches through the actual connector service without fetching metadata', async () => {
  const fetchImpl = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ esearchresult: { count: '0', idlist: [] } }))
  const connectors = new ConnectorService({
    registry: createConnectorRegistry(PUBMED_TOOLS),
    engine: new ParserEngine({ fetchImpl, retries: 0 }),
    getConnectors: () => ({ enabledIds: [], autoAllowIds: ['pubmed'] }),
    resolveApiKey: () => undefined
  })
  await expect(
    new LiteratureSourceSearch(connectorPubmedSearchProvider(connectors)).run({
      source: 'pubmed',
      query: 'test'
    })
  ).resolves.toMatchObject({ total: 0, items: [], omittedPmids: [], nextOffset: null })
  expect(fetchImpl).toHaveBeenCalledTimes(1)
})

it('returns usable PubMed matches with unmatched query terms through the connector service', async () => {
  const fetchImpl = vi.fn<typeof fetch>(async (input) => {
    if (String(input).includes('esearch.fcgi'))
      return Response.json({
        esearchresult: {
          count: '2',
          idlist: ['123'],
          errorlist: { phrasesnotfound: ['unknown phrase'], fieldsnotfound: ['unknownfield'] }
        }
      })
    return new Response(
      '<PubmedArticleSet><PubmedArticle><MedlineCitation><PMID>123</PMID><Article><ArticleTitle>Usable match</ArticleTitle></Article></MedlineCitation></PubmedArticle></PubmedArticleSet>'
    )
  })
  const connectors = new ConnectorService({
    registry: createConnectorRegistry(PUBMED_TOOLS),
    engine: new ParserEngine({ fetchImpl, retries: 0 }),
    getConnectors: () => ({ enabledIds: [], autoAllowIds: ['pubmed'] }),
    resolveApiKey: () => undefined
  })
  await expect(
    new LiteratureSourceSearch(connectorPubmedSearchProvider(connectors)).run({
      source: 'pubmed',
      query: 'unknown phrase OR sleep'
    })
  ).resolves.toMatchObject({
    total: 2,
    nextOffset: 1,
    items: [{ title: 'Usable match' }],
    unmatchedTerms: ['unknown phrase', 'unknownfield']
  })
})

it('allows manual database search while the same disabled Connector remains blocked before networking', async () => {
  const fetchImpl = vi.fn<typeof fetch>(async (input) =>
    String(input).includes('esearch.fcgi')
      ? Response.json({ esearchresult: { count: '1', idlist: ['123'] } })
      : new Response(
          '<PubmedArticleSet><PubmedArticle><MedlineCitation><PMID>123</PMID><Article><ArticleTitle>Manual match</ArticleTitle></Article></MedlineCitation></PubmedArticle></PubmedArticleSet>'
        )
  )
  const engine = new ParserEngine({ fetchImpl, retries: 0 })
  const settings = {
    enabledIds: [],
    autoAllowIds: ['pubmed'],
    disabledConnectorIds: ['pubmed'],
    blockedToolIds: ['pubmed/search_articles', 'pubmed/get_article_metadata']
  }
  const connectors = new ConnectorService({
    registry: createConnectorRegistry(PUBMED_TOOLS),
    engine,
    getConnectors: () => settings,
    resolveApiKey: () => undefined
  })
  const connectorSearch = new LiteratureSourceSearch(connectorPubmedSearchProvider(connectors))
  const manualSearch = new LiteratureSourceSearch(
    createManualPubmedTransport({ engine, readCredentials: async () => ({}) })
  )
  const request = { source: 'pubmed' as const, query: 'manual test' }
  await expect(connectorSearch.run(request)).rejects.toMatchObject({
    category: 'connector_disabled'
  })
  expect(fetchImpl).not.toHaveBeenCalled()
  await expect(manualSearch.run(request)).resolves.toMatchObject({
    total: 1,
    items: [{ title: 'Manual match', identifiers: [{ scheme: 'pmid', value: '123' }] }]
  })
  expect(fetchImpl).toHaveBeenCalledTimes(2)
  await expect(connectorSearch.run(request)).rejects.toMatchObject({
    category: 'connector_disabled'
  })
  expect(fetchImpl).toHaveBeenCalledTimes(2)
  expect(settings.disabledConnectorIds).toEqual(['pubmed'])
  expect(settings.blockedToolIds).toEqual(['pubmed/search_articles', 'pubmed/get_article_metadata'])
})

it('stops manual database search before metadata when its caller cancels the search response', async () => {
  const controller = new AbortController()
  const fetchImpl = vi.fn<typeof fetch>(async () => {
    controller.abort()
    return Response.json({ esearchresult: { count: '1', idlist: ['123'] } })
  })
  const search = new LiteratureSourceSearch(
    createManualPubmedTransport({
      engine: new ParserEngine({ fetchImpl, retries: 0 }),
      readCredentials: async () => ({})
    })
  )
  await expect(search.run({ source: 'pubmed', query: 'test' }, controller.signal)).rejects.toThrow(
    /abort/i
  )
  expect(fetchImpl).toHaveBeenCalledTimes(1)
})

it('propagates manual PubMed HTTP failures without starting a metadata request', async () => {
  const fetchImpl = vi
    .fn<typeof fetch>()
    .mockResolvedValue(new Response('Unavailable', { status: 503 }))
  const search = new LiteratureSourceSearch(
    createManualPubmedTransport({
      engine: new ParserEngine({ fetchImpl, retries: 0 }),
      readCredentials: async () => ({})
    })
  )
  await expect(search.run({ source: 'pubmed', query: 'test' })).rejects.toMatchObject({
    status: 503
  })
  expect(fetchImpl).toHaveBeenCalledTimes(1)
})

it('preserves the Connector enablement and per-tool permission gate before any network request', async () => {
  const fetchImpl = vi.fn<typeof fetch>()
  const settings = {
    enabledIds: [],
    autoAllowIds: ['pubmed'],
    disabledConnectorIds: ['pubmed'],
    blockedToolIds: [] as string[]
  }
  const resolveApiKey = vi.fn(() => {
    throw new Error('credentials must stay unread')
  })
  const connectors = new ConnectorService({
    registry: createConnectorRegistry(PUBMED_TOOLS),
    engine: new ParserEngine({ fetchImpl, retries: 0 }),
    getConnectors: () => settings,
    resolveApiKey
  })
  const search = new LiteratureSourceSearch(connectorPubmedSearchProvider(connectors))
  await expect(search.run({ source: 'pubmed', query: 'test' })).rejects.toMatchObject({
    category: 'connector_disabled'
  })
  settings.disabledConnectorIds = []
  settings.blockedToolIds = ['pubmed/search_articles']
  await expect(search.run({ source: 'pubmed', query: 'test' })).rejects.toThrow(/blocked/)
  expect(resolveApiKey).not.toHaveBeenCalled()
  expect(fetchImpl).not.toHaveBeenCalled()
})

it.each(['connector_policy_blocked', 'approval_unavailable', 'user_denied'] as const)(
  'propagates %s from the Connector to Literature before networking',
  async (category) => {
    const fetchImpl = vi.fn<typeof fetch>()
    const requestApproval = vi.fn().mockResolvedValue('deny')
    const tool = 'pubmed/search_articles'
    const connectors = new ConnectorService({
      registry: createConnectorRegistry(PUBMED_TOOLS),
      engine: new ParserEngine({ fetchImpl }),
      getConnectors: () => ({
        enabledIds: [],
        autoAllowIds: [],
        blockedToolIds: category === 'connector_policy_blocked' ? [tool] : [],
        askToolIds: [tool]
      }),
      resolveApiKey: () => undefined,
      requestApproval: category === 'approval_unavailable' ? undefined : requestApproval
    })
    const search = new LiteratureSourceSearch(connectorPubmedSearchProvider(connectors))
    const request = { source: 'pubmed' as const, query: 'sleep' }
    const run = vi.spyOn(search, 'run')
    const owner = createLiteratureCommandOwner({
      literatureSourceSearch: search
    } as unknown as Parameters<typeof createLiteratureCommandOwner>[0])
    await expect(owner.searchSource(request)).rejects.toMatchObject({
      message: '[literature-source-search:denied]'
    })
    await expect(run.mock.results[0].value).rejects.toMatchObject({ category })
    expect(requestApproval).toHaveBeenCalledTimes(category === 'user_denied' ? 1 : 0)
    expect(fetchImpl).not.toHaveBeenCalled()
  }
)

it('rechecks permission for metadata after the search request completes', async () => {
  const settings = {
    enabledIds: [],
    autoAllowIds: ['pubmed'],
    blockedToolIds: [] as string[]
  }
  const fetchImpl = vi.fn<typeof fetch>(async () => {
    settings.blockedToolIds.push('pubmed/get_article_metadata')
    return Response.json({ esearchresult: { count: '1', idlist: ['123'] } })
  })
  const connectors = new ConnectorService({
    registry: createConnectorRegistry(PUBMED_TOOLS),
    engine: new ParserEngine({ fetchImpl, retries: 0 }),
    getConnectors: () => settings,
    resolveApiKey: () => undefined
  })
  await expect(
    new LiteratureSourceSearch(connectorPubmedSearchProvider(connectors)).run({
      source: 'pubmed',
      query: 'test'
    })
  ).rejects.toThrow(/blocked/)
  expect(fetchImpl).toHaveBeenCalledTimes(1)
})

it('keeps search order, omits missing/invalid/foreign metadata, and advances by raw page size', async () => {
  const call = vi
    .fn()
    .mockResolvedValueOnce(page(['2', '1', '3', '2', '4'], 9))
    .mockResolvedValueOnce({
      articles: [
        article('1'),
        article('2'),
        article('2', 'Duplicate'),
        article('3', ''),
        article('999', 'Foreign')
      ]
    })
  const result = await new LiteratureSourceSearch(connectorPubmedSearchProvider({ call })).run({
    source: 'pubmed',
    query: 'test'
  })
  expect(result.items.map((item) => item.title)).toEqual(['Paper 2', 'Paper 1'])
  expect(result.omittedPmids).toEqual(['3', '4'])
  expect(result).not.toHaveProperty('unsupportedBookPmids')
  expect(result.nextOffset).toBe(5)
  expect(call.mock.calls[1][2]).toEqual({ pmids: ['2', '1', '3', '4'] })
})

it('preserves unsupported book diagnostics through Connector hydration and the public result contract', async () => {
  const fetchImpl = vi.fn<typeof fetch>(async (input) => {
    const url = new URL(String(input))
    if (url.pathname.endsWith('esearch.fcgi')) {
      return Response.json({ esearchresult: { count: '4', idlist: ['2', '1', '3', '4'] } })
    }
    expect(url.searchParams.get('id')).toBe('2,1,3,4')
    return new Response(`<PubmedArticleSet>
      <PubmedArticle><MedlineCitation><PMID>1</PMID><Article>
        <ArticleTitle>Journal article</ArticleTitle>
      </Article></MedlineCitation></PubmedArticle>
      <PubmedBookArticle><BookDocument><PMID>2</PMID>
        <Book><BookTitle>A book</BookTitle></Book>
      </BookDocument></PubmedBookArticle>
      <PubmedBookArticle><BookDocument><PMID>4</PMID>
        <Book><BookTitle>A book</BookTitle></Book><ArticleTitle>A chapter</ArticleTitle>
      </BookDocument></PubmedBookArticle>
    </PubmedArticleSet>`)
  })
  const connectors = new ConnectorService({
    registry: createConnectorRegistry(PUBMED_TOOLS),
    engine: new ParserEngine({ fetchImpl, retries: 0 }),
    getConnectors: () => ({ enabledIds: [], autoAllowIds: ['pubmed'] }),
    resolveApiKey: () => undefined
  })
  const result = await new LiteratureSourceSearch(connectorPubmedSearchProvider(connectors)).run({
    source: 'pubmed',
    query: 'test'
  })
  expect(result.items.map((item) => item.title)).toEqual(['Journal article'])
  expect(result.omittedPmids).toEqual(['2', '3', '4'])
  expect(result.unsupportedBookPmids).toEqual(['2', '4'])
  expect(result.nextOffset).toBeNull()
  expect(literatureSourceSearchResultSchema.parse(result)).toEqual(result)
  const legacyResult = { ...result }
  delete legacyResult.unsupportedBookPmids
  expect(literatureSourceSearchResultSchema.parse(legacyResult)).toEqual(legacyResult)
})

it.each([
  [9980, 19],
  [9998, 1]
])(
  'stops at PubMed’s accessible 9,999-record boundary (offset %i, count %i)',
  async (offset, count) => {
    const pmids = Array.from({ length: count }, (_, index) => String(index + 1))
    const call = vi
      .fn()
      .mockResolvedValueOnce(page(pmids, 40_000))
      .mockResolvedValueOnce({ articles: pmids.map((pmid) => article(pmid)) })
    const result = await new LiteratureSourceSearch(connectorPubmedSearchProvider({ call })).run({
      source: 'pubmed',
      query: 'test',
      offset,
      limit: 50
    })
    expect(call.mock.calls[0][2]).toEqual({ query: 'test', retstart: offset, max_results: count })
    expect(result).toMatchObject({ total: 40_000, searchableTotal: 9_999, nextOffset: null })
  }
)

it.each([{ ...page(['1', '1'], 1) }, { ...page(['1']), returned_count: 2 }, page([], 5)])(
  'rejects inconsistent raw pages before metadata filtering: %j',
  async (response) => {
    const call = vi.fn().mockResolvedValue(response)
    await expect(
      new LiteratureSourceSearch(connectorPubmedSearchProvider({ call })).run({
        source: 'pubmed',
        query: 'test'
      })
    ).rejects.toThrow(/inconsistent/)
    expect(call).toHaveBeenCalledTimes(1)
  }
)

it('returns an empty result without metadata requests when no matches remain', async () => {
  const call = vi.fn().mockResolvedValue(page([], 0))
  expect(
    await new LiteratureSourceSearch(connectorPubmedSearchProvider({ call })).run({
      source: 'pubmed',
      query: 'none'
    })
  ).toMatchObject({ total: 0, items: [], nextOffset: null, omittedPmids: [] })
  expect(call).toHaveBeenCalledTimes(1)
})

it('propagates cancellation between search and metadata requests', async () => {
  const controller = new AbortController()
  const call = vi.fn().mockImplementation(async () => {
    controller.abort()
    return page(['123'])
  })
  await expect(
    new LiteratureSourceSearch(connectorPubmedSearchProvider({ call })).run(
      { source: 'pubmed', query: 'test' },
      controller.signal
    )
  ).rejects.toThrow(/abort/i)
  expect(call).toHaveBeenCalledTimes(1)
})

it.each([
  { source: 'other', query: 'test' },
  { source: 'pubmed', query: ' ' },
  { source: 'pubmed', query: 'test', limit: 51 },
  { source: 'pubmed', query: 'test', offset: 10_000 },
  { source: 'pubmed', query: 'test', offset: 9999 },
  { source: 'pubmed', query: 'test', connector: 'other' }
])('rejects unsupported source and request fields: %j', (input) => {
  expect(literatureSourceSearchRequestSchema.safeParse(input).success).toBe(false)
})

it.each([
  ['desktop user', () => createElectronCallerContext(1), 'manual'],
  ['Web or CLI/MCP client', () => createWebCallerContext('source-search-web'), 'connector'],
  ['task automation', () => createTaskCallerContext(), 'connector'],
  [
    'desktop automation',
    () =>
      createCallerContext({
        ...createElectronCallerContext(2),
        principalKind: 'automation',
        actionOrigin: 'automation'
      }),
    'connector'
  ],
  [
    'desktop agent action from a human principal',
    () =>
      createCallerContext({
        ...createElectronCallerContext(3),
        actionOrigin: 'agent-session'
      }),
    'connector'
  ]
] as const)(
  'routes %s source search through the trusted caller boundary',
  async (_label, createCaller, access) => {
    const router = createApplicationCommandRouter()
    const result = {
      source: 'pubmed',
      query: 'test',
      total: 0,
      searchableTotal: 0,
      offset: 0,
      nextOffset: null,
      items: [],
      omittedPmids: []
    }
    const connectorRun = vi.fn().mockResolvedValue(result)
    const manualRun = vi.fn().mockResolvedValue(result)
    const owner = createLiteratureCommandOwner({
      literatureSourceSearch: { run: connectorRun },
      manualLiteratureSourceSearch: { run: manualRun }
    } as unknown as Parameters<typeof createLiteratureCommandOwner>[0])
    const installation = registerLiteratureApplicationCommands(router.registrar, owner)
    const leases = new ApplicationCallerLeaseRegistry()
    const callerContext = createCaller()
    const caller = leases.acquire(callerContext)
    const request = { source: 'pubmed' as const, query: 'test' }
    const invalidRequest = { ...request, access: 'manual' }
    try {
      await expect(
        router.dispatcher.invoke(literatureApplicationCommands.searchSource, {
          args: [request],
          callerContext,
          callerLease: caller.lease
        })
      ).resolves.toEqual(result)
      const selected = access === 'manual' ? manualRun : connectorRun
      const unselected = access === 'manual' ? connectorRun : manualRun
      expect(selected).toHaveBeenCalledExactlyOnceWith(request, expect.any(AbortSignal))
      expect(unselected).not.toHaveBeenCalled()
      await expect(
        router.dispatcher.invoke(literatureApplicationCommands.searchSource, {
          args: [invalidRequest],
          callerContext,
          callerLease: caller.lease
        })
      ).rejects.toMatchObject({ code: 'invalid-command-arguments' })
      expect(selected).toHaveBeenCalledTimes(1)
      expect(unselected).not.toHaveBeenCalled()
    } finally {
      installation.uninstall()
      await installation.whenIdle()
    }
  }
)

it('binds registered search cancellation to its caller and validates the DTO before dispatch', async () => {
  const router = createApplicationCommandRouter()
  const received = Promise.withResolvers<AbortSignal>()
  const searchSource = vi.fn(async (_request, signal: AbortSignal) => {
    received.resolve(signal)
    return new Promise<never>((_resolve, reject) =>
      signal.addEventListener('abort', () => reject(signal.reason), { once: true })
    )
  })
  const installation = registerLiteratureApplicationCommands(router.registrar, {
    searchSource
  } as unknown as Parameters<typeof registerLiteratureApplicationCommands>[1])
  const leases = new ApplicationCallerLeaseRegistry()
  const callerContext = createWebCallerContext('source-search')
  const caller = leases.acquire(callerContext)
  const invoke = (
    command: Parameters<typeof router.dispatcher.invoke>[0],
    args: readonly unknown[]
  ): Promise<unknown> =>
    router.dispatcher.invoke(command, { args, callerContext, callerLease: caller.lease })
  try {
    await expect(
      invoke(literatureApplicationCommands.searchSource, [
        { source: 'pubmed', query: 'test', unknown: true }
      ])
    ).rejects.toMatchObject({ code: 'invalid-command-arguments' })
    expect(searchSource).not.toHaveBeenCalled()
    const pending = invoke(literatureApplicationCommands.searchSource, [
      { source: 'pubmed', query: 'test', requestId: '11111111-1111-4111-8111-111111111111' }
    ])
    const aborted = expect(pending).rejects.toThrow(/abort/i)
    const signal = await received.promise
    await invoke(literatureApplicationCommands.cancelRelated, [
      { requestId: '11111111-1111-4111-8111-111111111111' }
    ])
    expect(signal.aborted).toBe(true)
    await aborted
  } finally {
    installation.uninstall()
    await installation.whenIdle()
  }
})

it.each(['manual', 'connector'] as const)(
  'classifies the %s whole-request deadline while preserving explicit caller cancellation',
  async (access) => {
    const fetchImpl = vi.fn<typeof fetch>(
      (_input, init) =>
        new Promise((_resolve, reject) => {
          const signal = init?.signal
          signal?.addEventListener('abort', () => reject(signal.reason), { once: true })
        })
    )
    const engine = new ParserEngine({ fetchImpl, retries: 0, totalTimeoutMs: 10 })
    const provider =
      access === 'manual'
        ? createManualPubmedTransport({ engine, readCredentials: async () => ({}) })
        : connectorPubmedSearchProvider(
            new ConnectorService({
              registry: createConnectorRegistry(PUBMED_TOOLS),
              engine,
              getConnectors: () => ({ enabledIds: [], autoAllowIds: ['pubmed'] }),
              resolveApiKey: () => undefined
            })
          )
    const search = new LiteratureSourceSearch(provider)
    await expect(search.run({ source: 'pubmed', query: 'gene' })).rejects.toMatchObject({
      code: 'timeout',
      source: 'pubmed'
    })
    const cancelled = new Error('caller cancelled')
    const controller = new AbortController()
    controller.abort(cancelled)
    await expect(search.run({ source: 'pubmed', query: 'gene' }, controller.signal)).rejects.toBe(
      cancelled
    )
  }
)
