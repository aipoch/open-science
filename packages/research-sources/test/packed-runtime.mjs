import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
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
const transport = {
  async fetchJson(url) {
    urls.push(new URL(url))
    return { esearchresult: { count: '1', idlist: ['1'] } }
  },
  async fetchText(url) {
    urls.push(new URL(url))
    return '<PubmedArticleSet><PubmedArticle><MedlineCitation><PMID>1</PMID><Article><ArticleTitle>Packed metadata</ArticleTitle></Article></MedlineCitation></PubmedArticle></PubmedArticleSet>'
  }
}
assert.deepEqual((await searchPubmedArticles(transport, { query: 'gene' })).pmids, ['1'])
assert.equal(
  (await getPubmedArticleMetadata(transport, { pmids: ['1'] })).articles[0].title,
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
  'pubmedArticleSchema',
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

const page = await searchPubmedSource(
  {
    searchArticles: (options) => searchPubmedArticles(transport, options),
    getArticleMetadata: (options) => getPubmedArticleMetadata(transport, options)
  },
  { query: 'gene' }
)
assert.equal(page.articles[0].title, 'Packed metadata')
assert.equal(page.nextOffset, null)
