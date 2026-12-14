import { describe, expect, it, vi } from 'vitest'
import { composeResearchSources } from './research-sources'

// Manual PubMed search must work even when the Connector runtime is unavailable.
vi.mock('@aipoch/connector-core', () => {
  throw new Error('Manual PubMed search loaded connector-core')
})

const articleXml = `<PubmedArticleSet><PubmedArticle>
  <MedlineCitation><PMID>42</PMID><Article><ArticleTitle>Research source result</ArticleTitle>
  <Journal><Title>Research Journal</Title></Journal></Article></MedlineCitation>
</PubmedArticle></PubmedArticleSet>`

describe('Research source composition', () => {
  it('reads current NCBI credentials directly while Connector settings deny the same tools', async () => {
    const connectors = {
      enabledIds: [],
      autoAllowIds: [],
      disabledConnectorIds: ['pubmed'],
      blockedToolIds: ['pubmed/search_articles', 'pubmed/get_article_metadata'],
      contactEmail: 'first@example.test',
      ncbiApiKeyRef: 'first-key-ref',
      openAlexApiKeyRef: 'unrelated-key-ref'
    }
    const settingsRepository = {
      getSettings: vi.fn().mockResolvedValue({ connectors })
    }
    const resolveApiKey = vi.fn((ref?: string) =>
      ref === 'first-key-ref' ? 'first-api-key' : 'second-api-key'
    )
    const requests: URL[] = []
    const fetchImpl = vi.fn<typeof fetch>(async (input) => {
      const url = new URL(String(input))
      requests.push(url)
      if (url.pathname.endsWith('esearch.fcgi')) {
        settingsRepository.getSettings.mockResolvedValue({
          connectors: {
            ...connectors,
            contactEmail: 'second@example.test',
            ncbiApiKeyRef: 'second-key-ref'
          }
        })
        return Response.json({ esearchresult: { count: '1', idlist: ['42'] } })
      }
      return new Response(articleXml)
    })
    const { manualLiteratureSourceSearch } = composeResearchSources({
      settingsRepository,
      fetchImpl,
      resolveApiKey
    })
    const result = await manualLiteratureSourceSearch.run({ source: 'pubmed', query: 'cancer' })
    expect(result.items).toHaveLength(1)
    expect(result.items[0].title).toBe('Research source result')
    expect(
      requests.map((url) => [url.searchParams.get('email'), url.searchParams.get('api_key')])
    ).toEqual([
      ['first@example.test', 'first-api-key'],
      ['second@example.test', 'second-api-key']
    ])
    expect(resolveApiKey.mock.calls).toEqual([['first-key-ref'], ['second-key-ref']])
  })

  it('propagates manual cancellation to the shared bounded HTTP request without retrying', async () => {
    const cancellation = new AbortController()
    const cancelled = new Error('manual search cancelled')
    let requestSignal: AbortSignal | undefined
    const fetchImpl = vi.fn<typeof fetch>((_input, init) => {
      requestSignal = init?.signal ?? undefined
      return new Promise((_resolve, reject) => {
        requestSignal?.addEventListener('abort', () => reject(requestSignal?.reason), {
          once: true
        })
      })
    })
    const { manualLiteratureSourceSearch } = composeResearchSources({
      settingsRepository: { getSettings: async () => ({}) },
      fetchImpl,
      resolveApiKey: () => undefined
    })
    const result = manualLiteratureSourceSearch
      .run({ source: 'pubmed', query: 'cancer' }, cancellation.signal)
      .catch((error: unknown) => error)
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledOnce())
    cancellation.abort(cancelled)
    expect(await result).toBe(cancelled)
    expect(requestSignal?.aborted).toBe(true)
    expect(fetchImpl).toHaveBeenCalledOnce()
  })
})
