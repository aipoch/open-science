import { randomBytes } from 'node:crypto'
import { basename } from 'node:path'

import type {
  ConnectorTemplateDefinition,
  ConnectorTemplateDiagnostic,
  ConnectorTemplateExportFormat,
  ConnectorTemplateExportPreview,
  CustomServerTransport
} from '../../shared/settings'
import { parseConnectorTemplate } from '../../shared/connector-template'
export {
  hasEmbeddedConnectorCredentials,
  parseConnectorTemplate
} from '../../shared/connector-template'

export type ConnectorTemplateSource = {
  id: string
  name: string
  displayName: string
  description?: string
  transport: CustomServerTransport
  command?: string
  args?: string[]
  url?: string
  environmentNames?: string[]
  headerNames?: string[]
  oauth?: ConnectorTemplateDefinition['oauth']
  hasOAuthClientSecret?: boolean
}

export type ConnectorTemplateExport = {
  preview: ConnectorTemplateExportPreview
  contents?: string
  mcpClientContents?: string
}

const CONNECTOR_TEMPLATE_DIGEST_CACHE_LIMIT = 64

// Keeps preview digests opaque to the renderer without persisting exported connector metadata.
const connectorTemplateDigests = new Map<string, string>()

const connectorTemplateDigest = (contents: string): string => {
  const existing = connectorTemplateDigests.get(contents)
  if (existing) {
    connectorTemplateDigests.delete(contents)
    connectorTemplateDigests.set(contents, existing)
    return existing
  }

  const digest = randomBytes(32).toString('hex')
  connectorTemplateDigests.set(contents, digest)
  if (connectorTemplateDigests.size > CONNECTOR_TEMPLATE_DIGEST_CACHE_LIMIT) {
    const oldest = connectorTemplateDigests.keys().next()
    if (!oldest.done) connectorTemplateDigests.delete(oldest.value)
  }
  return digest
}

export const templateJson = (definition: ConnectorTemplateDefinition): string => {
  const { requiredSecrets, oauth } = definition
  return `${JSON.stringify(
    {
      schema_version: definition.schemaVersion,
      kind: definition.kind,
      name: definition.name,
      display_name: definition.displayName,
      transport: definition.transport,
      description: definition.description || undefined,
      command: definition.command || undefined,
      args: definition.args,
      url: definition.url || undefined,
      required_secrets: requiredSecrets && {
        environment: requiredSecrets.environment,
        headers: requiredSecrets.headers,
        oauth_client_secret: requiredSecrets.oauthClientSecret || undefined
      },
      oauth: oauth && {
        client_metadata_url: oauth.clientMetadataUrl || undefined,
        authorization_server_url: oauth.authorizationServerUrl || undefined,
        scopes: oauth.scopes,
        client_id: oauth.clientId || undefined,
        redirect_uri: oauth.redirectUri || undefined
      }
    },
    null,
    2
  )}\n`
}

const secretPlaceholders = (names: readonly string[]): Record<string, string> =>
  Object.fromEntries(names.map((name) => [name, `\${${name}}`]))

export const mcpClientJson = (definition: ConnectorTemplateDefinition): string =>
  `${JSON.stringify(
    {
      mcpServers: {
        [definition.name]:
          definition.transport === 'stdio'
            ? {
                command: definition.command,
                ...(definition.args !== undefined ? { args: definition.args } : {}),
                ...(definition.requiredSecrets?.environment?.length
                  ? { env: secretPlaceholders(definition.requiredSecrets.environment) }
                  : {})
              }
            : {
                type: definition.transport === 'sse' ? 'sse' : 'http',
                url: definition.url,
                ...(definition.requiredSecrets?.headers?.length
                  ? { headers: secretPlaceholders(definition.requiredSecrets.headers) }
                  : {})
              }
      }
    },
    null,
    2
  )}\n`

export const connectorTemplateExportSelection = (
  result: ConnectorTemplateExport,
  format: ConnectorTemplateExportFormat
): { digest?: string; suggestedFileName?: string; contents?: string } =>
  format === 'mcp-client'
    ? {
        digest: result.preview.mcpClientDigest,
        suggestedFileName: result.preview.mcpClientSuggestedFileName,
        contents: result.mcpClientContents
      }
    : {
        digest: result.preview.digest,
        suggestedFileName: result.preview.suggestedFileName,
        contents: result.contents
      }

export const buildConnectorTemplateExport = (
  source: ConnectorTemplateSource
): ConnectorTemplateExport => {
  const definition: ConnectorTemplateDefinition = {
    schemaVersion: 1,
    kind: 'open-science.connector',
    name: source.name,
    displayName: source.displayName,
    transport: source.transport,
    ...(source.description ? { description: source.description } : {}),
    ...(source.command ? { command: source.command } : {}),
    ...(source.args !== undefined ? { args: [...source.args] } : {}),
    ...(source.url ? { url: source.url } : {}),
    ...(source.environmentNames?.length || source.headerNames?.length || source.hasOAuthClientSecret
      ? {
          requiredSecrets: {
            ...(source.environmentNames?.length
              ? { environment: [...new Set(source.environmentNames)] }
              : {}),
            ...(source.headerNames?.length ? { headers: [...new Set(source.headerNames)] } : {}),
            ...(source.hasOAuthClientSecret ? { oauthClientSecret: true } : {})
          }
        }
      : {}),
    ...(source.oauth ? { oauth: source.oauth } : {})
  }
  const contents = templateJson(definition)
  const parsed = parseConnectorTemplate(contents)
  if (!parsed.ready) {
    return {
      preview: {
        ...parsed,
        connectorId: source.id
      }
    }
  }

  const digest = connectorTemplateDigest(contents)
  const mcpClientContents = mcpClientJson(definition)
  const mcpClientDigest = connectorTemplateDigest(mcpClientContents)
  const mcpClientDiagnostics: ConnectorTemplateDiagnostic[] = source.oauth
    ? [
        {
          severity: 'warning',
          code: 'connector-template.mcp-oauth-excluded',
          message:
            'OAuth registration and OAuth tokens were excluded from the MCP client configuration.'
        }
      ]
    : []
  return {
    preview: {
      ...parsed,
      connectorId: source.id,
      digest,
      suggestedFileName: `open-science-connector-${source.name}.json`,
      mcpClientDigest,
      mcpClientSuggestedFileName: `mcp-${source.name}.json`,
      ...(mcpClientDiagnostics.length ? { mcpClientDiagnostics } : {})
    },
    contents,
    mcpClientContents
  }
}

export const selectedConnectorTemplateFileName = (filePath: string): string => basename(filePath)
