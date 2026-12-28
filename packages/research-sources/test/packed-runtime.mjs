import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { ResearchHttpClient } from '@aipoch/research-sources/http'
import {
  getPubmedArticleMetadata,
  searchPubmedArticles,
  searchPubmedSource
} from '@aipoch/research-sources/pubmed'
import {
  ResearchSourceError,
  isResearchSourceError,
  withSourceErrors
} from '@aipoch/research-sources/errors'

const require = createRequire(import.meta.url)
assert.equal(require('@aipoch/research-sources/pubmed').searchPubmedArticles, searchPubmedArticles)
const urls = []
const client = new ResearchHttpClient({
  async fetchImpl(input) {
    const url = new URL(input)
    urls.push(url)
    if (url.pathname.endsWith('/esearch.fcgi')) {
      return Response.json({ esearchresult: { count: '1', idlist: ['1'] } })
    }
    assert.ok(url.pathname.endsWith('/efetch.fcgi'))
    return new Response(
      '<PubmedArticleSet><PubmedArticle><MedlineCitation><PMID>1</PMID><Article><ArticleTitle>Packed metadata</ArticleTitle></Article></MedlineCitation></PubmedArticle></PubmedArticleSet>'
    )
  }
})
const provider = {
  searchArticles: (options) =>
    client.withTransport({}, (ctx) => searchPubmedArticles(ctx, options)),
  getArticleMetadata: (options) =>
    client.withTransport({}, (ctx) => getPubmedArticleMetadata(ctx, options))
}
assert.deepEqual((await provider.searchArticles({ query: 'gene' })).pmids, ['1'])
assert.equal(
  (await provider.getArticleMetadata({ pmids: ['1'] })).articles[0].title,
  'Packed metadata'
)
assert.deepEqual(
  urls.map((url) => url.origin),
  ['https://eutils.ncbi.nlm.nih.gov', 'https://eutils.ncbi.nlm.nih.gov']
)
assert.deepEqual(Object.keys(require('@aipoch/research-sources/pubmed')).sort(), [
  'PUBMED_SEARCH_ACCESSIBLE_LIMIT',
  'PUBMED_TOOL_ID',
  'getPubmedArticleMetadata',
  'pubmedEutilsUrl',
  'pubmedNcbiEtiquette',
  'searchPubmedArticles',
  'searchPubmedSource'
])

assert.equal(require('@aipoch/research-sources/errors').ResearchSourceError, ResearchSourceError)
await assert.rejects(
  withSourceErrors('pubmed', async () => {
    throw Object.assign(new Error('secret transport detail'), { status: 429 })
  }),
  (error) =>
    error instanceof ResearchSourceError &&
    isResearchSourceError(error) &&
    error.code === 'rate_limited' &&
    !error.message.includes('secret')
)

const page = await searchPubmedSource(provider, { query: 'gene' })
assert.equal(page.articles[0].title, 'Packed metadata')
assert.equal(page.nextOffset, null)
