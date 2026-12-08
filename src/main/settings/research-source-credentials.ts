import type { PubmedCredentials } from '@aipoch/research-sources/pubmed'
import type { StoredConnectors } from './types'

/** Resolve only NCBI settings, at the authorized request boundary. */
export const resolvePubmedCredentials = (
  settings: Pick<StoredConnectors, 'contactEmail' | 'ncbiApiKeyRef'> | undefined,
  resolveApiKey: (ref?: string) => string | undefined
): PubmedCredentials => ({
  ncbiEmail: settings?.contactEmail,
  ncbiApiKey: resolveApiKey(settings?.ncbiApiKeyRef)
})
