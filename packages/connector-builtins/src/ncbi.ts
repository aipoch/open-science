import type { ConnectorCredentials } from '@aipoch/connector-core'
import { pubmedNcbiEtiquette } from '@aipoch/research-sources/pubmed'

export function ncbiEtiquette({ ncbiEmail, ncbiApiKey }: ConnectorCredentials): string {
  return pubmedNcbiEtiquette({ ncbiEmail, ncbiApiKey })
}
