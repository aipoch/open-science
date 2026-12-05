import { ParserEngine, type ToolContext } from '@aipoch/connector-core'
import { withSourceErrors } from '@aipoch/research-sources/errors'
import { redactSensitiveText } from '@aipoch/diagnostics'
import {
  searchPubmedArticles,
  getPubmedArticleMetadata,
  type PubmedCredentials
} from '@aipoch/research-sources/pubmed'
import { LiteratureSourceSearch, type PubmedSearchProvider } from '../literature/source-search'
import { netFetchStandard } from '../network-fetch'
import { resolvePubmedCredentials } from '../settings/research-source-credentials'
import { tryDecryptKey } from '../settings/crypto'
import type { StoredSettings } from '../settings/types'

const RESEARCH_SOURCE_USER_AGENT =
  'Mozilla/5.0 (compatible; Open-Science/1.0; +https://github.com/aipoch/open-science)'

/** Human-initiated database search owns its permission boundary. Only the two read-only PubMed
 * operations are exposed here; the shared HTTP pipeline owns deadlines, limits and cancellation. */
export const createManualPubmedTransport = ({
  engine,
  readCredentials
}: {
  engine: ParserEngine
  readCredentials: () => Promise<PubmedCredentials>
}): PubmedSearchProvider => {
  const invoke = async (
    operation: (context: ToolContext, credentials: PubmedCredentials) => Promise<unknown>,
    signal?: AbortSignal
  ): Promise<unknown> => {
    signal?.throwIfAborted()
    const credentials = await readCredentials()
    signal?.throwIfAborted()
    return withSourceErrors(
      'pubmed',
      () =>
        engine.withTransport(
          { ncbiEmail: credentials.ncbiEmail, ncbiApiKey: credentials.ncbiApiKey },
          (ctx) => operation(ctx, credentials),
          { signal, target: 'PubMed literature search' }
        ),
      signal
    )
  }
  return {
    searchArticles: (args, signal) =>
      invoke((ctx, credentials) => searchPubmedArticles(ctx, args, credentials), signal),
    getArticleMetadata: (args, signal) =>
      invoke((ctx, credentials) => getPubmedArticleMetadata(ctx, args, credentials), signal)
  }
}

export function composeResearchSources({
  settingsRepository,
  fetchImpl = netFetchStandard,
  resolveApiKey = tryDecryptKey
}: {
  settingsRepository: { getSettings(): Promise<Pick<StoredSettings, 'connectors'>> }
  fetchImpl?: typeof fetch
  resolveApiKey?: (ref?: string) => string | undefined
}): { manualLiteratureSourceSearch: LiteratureSourceSearch } {
  const engine = new ParserEngine({
    userAgent: RESEARCH_SOURCE_USER_AGENT,
    fetchImpl,
    redactDiagnosticText: redactSensitiveText
  })
  const provider = createManualPubmedTransport({
    engine,
    readCredentials: async () => {
      const settings = (await settingsRepository.getSettings()).connectors
      return resolvePubmedCredentials(settings, resolveApiKey)
    }
  })
  return { manualLiteratureSourceSearch: new LiteratureSourceSearch(provider) }
}
