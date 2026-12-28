import { withSourceErrors } from '@aipoch/research-sources/errors'
import type { PubmedSearchProvider } from '@aipoch/research-sources/pubmed'
import type { ConnectorService } from './service'

/** Agent database search retains the Connector enablement and tool policy boundary. */
export const connectorPubmedSearchProvider = (
  connectors: Pick<ConnectorService, 'call'>
): PubmedSearchProvider => {
  const invoke = async (
    method: string,
    args: Record<string, unknown>,
    signal?: AbortSignal
  ): Promise<unknown> => {
    try {
      return await connectors.call('pubmed', method, args, { origin: 'internal' }, signal)
    } catch (error) {
      signal?.throwIfAborted()
      // The engine owns the whole-call deadline, outside the source adapter invocation. Normalize
      // only its transport failures here; permission and configuration failures retain their identity.
      if (
        typeof error === 'object' &&
        error !== null &&
        (('status' in error && typeof error.status === 'number') ||
          ('code' in error && (error.code === 'timeout' || error.code === 'response_too_large')))
      ) {
        return withSourceErrors('pubmed', () => Promise.reject(error), signal)
      }
      throw error
    }
  }
  return {
    searchArticles: ({ query, offset, maxResults }, signal) =>
      invoke('search_articles', { query, retstart: offset, max_results: maxResults }, signal),
    getArticleMetadata: (args, signal) => invoke('get_article_metadata', args, signal)
  }
}
