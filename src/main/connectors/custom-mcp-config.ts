import { UnauthorizedError } from '@modelcontextprotocol/sdk/client/auth.js'
import {
  InvalidClientError,
  InvalidGrantError,
  UnauthorizedClientError
} from '@modelcontextprotocol/sdk/server/auth/errors.js'
import { McpToolCallError } from '@aipoch/connector-mcp-client'
import type { CustomMcpServerConfig } from '@aipoch/connector-mcp-client'
import type { StoredConnectors, StoredCustomMcpServer } from '../settings/types'
import { hasEmbeddedConnectorCredentials } from '../settings/connector-template'
import { ALL_CONNECTOR_IDS } from './registry'
import { validateResourceId } from '../../shared/resource-id'
import { customServerSecurityFingerprint } from '../settings/custom-server-identity'
import { isSecureCustomMcpUrl } from '@aipoch/connector-mcp-client'
import { hasAmbiguousCustomMcpCredentialNames } from '@aipoch/connector-mcp-client'

export type CustomMcpFailureAvailability = 'unavailable' | 'unauthenticated'

// JSON-RPC protocol errors (-32700..-32600) can only be produced by a response: the server
// received, parsed and answered the request, so transport and authentication worked. They are
// call-level failures (invalid arguments, unknown method, handler error), not availability
// failures — arming the breaker would hide the server's actionable message behind a generic
// `connector_unavailable` and block every later, correct call behind the backoff window. The
// SDK's client-side transport failures use MCP-specific codes outside this range
// (ConnectionClosed -32000, RequestTimeout -32001) and keep the `unavailable` classification;
// implementation-defined server codes in -32000..-32099 are excluded because that range
// collides with those client-side codes.
export const isJsonRpcProtocolError = (error: unknown): error is Error & { code: number } => {
  if (!(error instanceof Error)) return false
  const code = (error as Error & { code?: unknown }).code
  return typeof code === 'number' && code >= -32700 && code <= -32600
}

export const classifyCustomMcpFailure = (error: unknown): CustomMcpFailureAvailability => {
  // Tool result text belongs to the tool's business operation, not the transport's OAuth account.
  if (error instanceof McpToolCallError) return 'unavailable'
  if (error instanceof InvalidClientError || error instanceof UnauthorizedClientError)
    return 'unavailable'
  if (error instanceof InvalidGrantError) return 'unauthenticated'
  if (error instanceof UnauthorizedError) return 'unauthenticated'
  if (!(error instanceof Error)) return 'unavailable'
  const status =
    (error as Error & { status?: number; code?: number }).status ??
    (error as Error & { code?: number }).code
  if (status === 401 || /^401 Unauthorized\b/i.test(error.message)) return 'unauthenticated'
  return 'unavailable'
}

// Pure mapping/filtering helpers used to wire custom MCP servers into app bootstrap (ipc.ts).
// Split out from ipc.ts so they can be unit-tested without pulling in ipc.ts's Electron-touching
// transitive imports (acp/ipc, artifacts/ipc, settings/crypto, ...).
// See docs/internal/2026-07-12-custom-mcp-connectors-plan4.md §3.2/§3.4.

// Maps a stored custom MCP server to the config McpClientManager needs, for any supported
// transport. A stdio server with a missing command becomes an empty string so a misconfigured
// entry fails the connect attempt (caught by the caller) rather than throwing here.
export function toCustomMcpConfig(server: StoredCustomMcpServer): CustomMcpServerConfig {
  const oauthCredentialId = server.oauthRef?.startsWith('credential:')
    ? server.oauthRef.slice('credential:'.length)
    : undefined
  return {
    id: server.id,
    name: server.name,
    persistenceGuard: {
      configurationFingerprint: customServerSecurityFingerprint(server),
      ...(server.oauthClientSecretRef ? { oauthClientSecretRef: server.oauthClientSecretRef } : {})
    },
    transport: server.transport,
    command: server.command ?? '',
    args: server.args,
    env: server.env,
    url: server.url,
    headers: server.headers,
    ...(server.oauth
      ? {
          oauth: {
            ...server.oauth,
            ...(server.oauth.clientId && server.oauthClientSecret
              ? { clientSecret: server.oauthClientSecret }
              : {}),
            ...(server.oauthState ? { state: server.oauthState } : {}),
            ...(oauthCredentialId ? { credentialId: oauthCredentialId } : {})
          }
        }
      : {})
  }
}

// Supported custom MCP server transports: stdio plus the remote HTTP variants.
const SUPPORTED_CUSTOM_MCP_TRANSPORTS = new Set<StoredCustomMcpServer['transport']>([
  'stdio',
  'streamable_http',
  'sse'
])

// A name already owned by a bundled Connector or another custom record remains visible in Settings
// but cannot be exposed or dispatched.
export const isCustomMcpServerRouteSafe = (
  server: StoredCustomMcpServer,
  allServers: readonly StoredCustomMcpServer[]
): boolean => {
  if (
    validateResourceId(server.id) ||
    ALL_CONNECTOR_IDS.includes(server.id) ||
    ALL_CONNECTOR_IDS.includes(server.name) ||
    hasAmbiguousCustomMcpCredentialNames(server) ||
    (server.transport !== 'stdio' && (!server.url || !isSecureCustomMcpUrl(server.url)))
  ) {
    return false
  }

  return allServers.every(
    (candidate) =>
      candidate === server ||
      (candidate.id !== server.id &&
        candidate.name !== server.name &&
        candidate.id !== server.name &&
        candidate.name !== server.id)
  )
}

const hasResolvedSecretRecord = (
  refs: Record<string, string> | undefined,
  values: Record<string, string> | undefined
): boolean => !refs || Object.keys(refs).every((name) => Object.hasOwn(values ?? {}, name))

const hasCompleteCustomMcpCredentials = (server: StoredCustomMcpServer): boolean =>
  server.oauthCredentialUnavailable
    ? false
    : server.transport === 'stdio'
      ? hasResolvedSecretRecord(server.envRefs, server.env)
      : hasResolvedSecretRecord(server.headerRefs, server.headers) &&
        (!server.oauthClientSecretRef || server.oauthClientSecret !== undefined)

export const hasUsableCustomMcpCredentials = (server: StoredCustomMcpServer): boolean =>
  hasCompleteCustomMcpCredentials(server) && !hasEmbeddedConnectorCredentials(server)

// Selects runnable custom servers for discovery and skill-doc sync. OAuth Connectors remain absent
// until sign-in has produced an access token, even if an older settings record says enabled.
export function selectEnabledCustomServers(
  connectors: StoredConnectors | undefined
): StoredCustomMcpServer[] {
  const servers = connectors?.customMcpServers ?? []
  return servers.filter(
    (server) =>
      server.enabled &&
      isCustomMcpServerRouteSafe(server, servers) &&
      hasUsableCustomMcpCredentials(server) &&
      SUPPORTED_CUSTOM_MCP_TRANSPORTS.has(server.transport) &&
      (!server.oauth || Boolean(server.oauthState?.tokens?.access_token))
  )
}
