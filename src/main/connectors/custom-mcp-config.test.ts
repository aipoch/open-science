import { McpToolCallError } from '@aipoch/connector-mcp-client'
import { McpError } from '@modelcontextprotocol/sdk/types.js'
import {
  InvalidClientError,
  InvalidGrantError
} from '@modelcontextprotocol/sdk/server/auth/errors.js'
import { describe, it, expect } from 'vitest'
import {
  classifyCustomMcpFailure,
  isJsonRpcProtocolError,
  selectEnabledCustomServers,
  toCustomMcpConfig
} from './custom-mcp-config'
import type { StoredConnectors, StoredCustomMcpServer } from '../settings/types'

describe('toCustomMcpConfig', () => {
  it('maps a stored stdio server to a McpClientManager config', () => {
    const server: StoredCustomMcpServer = {
      id: 'srv-1',
      name: 'my-server',
      displayName: 'My Server',
      transport: 'stdio',
      command: 'npx',
      args: ['-y', 'some-mcp-server'],
      env: { FOO: 'bar' },
      enabled: true
    }

    expect(toCustomMcpConfig(server)).toEqual({
      id: 'srv-1',
      name: 'my-server',
      persistenceGuard: {
        configurationFingerprint: expect.any(String),
        oauthClientSecretRef: undefined
      },
      transport: 'stdio',
      command: 'npx',
      args: ['-y', 'some-mcp-server'],
      env: { FOO: 'bar' },
      url: undefined,
      headers: undefined
    })
  })

  it('falls back to an empty command when the stored server has none', () => {
    const server: StoredCustomMcpServer = {
      id: 'srv-1',
      name: 'my-server',
      displayName: 'My Server',
      transport: 'stdio',
      enabled: true
    }

    expect(toCustomMcpConfig(server).command).toBe('')
  })

  it('maps a remote server url/headers/transport', () => {
    const server: StoredCustomMcpServer = {
      id: 'srv-remote',
      name: 'remote-server',
      displayName: 'Remote Server',
      transport: 'streamable_http',
      url: 'https://example.com/mcp',
      headers: { Authorization: 'Bearer token' },
      enabled: true
    }

    expect(toCustomMcpConfig(server)).toEqual({
      id: 'srv-remote',
      name: 'remote-server',
      persistenceGuard: {
        configurationFingerprint: expect.any(String),
        oauthClientSecretRef: undefined
      },
      transport: 'streamable_http',
      command: '',
      args: undefined,
      env: undefined,
      url: 'https://example.com/mcp',
      headers: { Authorization: 'Bearer token' }
    })
  })

  it('maps OAuth configuration and decrypted state to the manager', () => {
    const server: StoredCustomMcpServer = {
      id: 'srv-oauth',
      name: 'oauth-server',
      displayName: 'OAuth Server',
      transport: 'streamable_http',
      url: 'https://example.com/mcp',
      oauth: {
        scopes: ['openid'],
        authorizationServerUrl: 'https://auth.example.test',
        clientId: 'registered-client'
      },
      oauthClientSecretRef: 'enc:registered-secret',
      oauthClientSecret: 'registered-secret',
      oauthState: { tokens: { access_token: 'access', token_type: 'Bearer' } },
      enabled: true
    }

    expect(toCustomMcpConfig(server)).toEqual({
      id: 'srv-oauth',
      name: 'oauth-server',
      persistenceGuard: {
        configurationFingerprint: expect.any(String),
        oauthClientSecretRef: 'enc:registered-secret'
      },
      transport: 'streamable_http',
      command: '',
      args: undefined,
      env: undefined,
      url: 'https://example.com/mcp',
      headers: undefined,
      oauth: {
        scopes: ['openid'],
        authorizationServerUrl: 'https://auth.example.test',
        clientId: 'registered-client',
        clientSecret: 'registered-secret',
        state: { tokens: { access_token: 'access', token_type: 'Bearer' } }
      }
    })
  })
})

describe('selectEnabledCustomServers', () => {
  it('excludes the legacy encori route without deleting or renaming its stored configuration', () => {
    const legacy: StoredCustomMcpServer = {
      id: 'legacy-encori',
      name: 'encori',
      displayName: 'ENCORI',
      transport: 'stdio',
      command: '/legacy/.venv/Scripts/encori-mcp.exe',
      args: [],
      enabled: true
    }
    const connectors = { enabledIds: [], autoAllowIds: [], customMcpServers: [legacy] }
    const before = structuredClone(connectors)
    expect(selectEnabledCustomServers(connectors)).toEqual([])
    expect(connectors).toEqual(before)
  })
  const stdioServer: StoredCustomMcpServer = {
    id: 'srv-stdio',
    name: 'stdio-server',
    displayName: 'Stdio Server',
    transport: 'stdio',
    command: 'npx',
    enabled: true
  }
  const disabledServer: StoredCustomMcpServer = {
    ...stdioServer,
    id: 'srv-off',
    name: 'disabled-server',
    displayName: 'Disabled Server',
    enabled: false
  }
  const remoteServer: StoredCustomMcpServer = {
    id: 'srv-remote',
    name: 'remote-server',
    displayName: 'Remote Server',
    transport: 'streamable_http',
    url: 'https://example.com/mcp',
    enabled: true
  }
  const sseServer: StoredCustomMcpServer = {
    id: 'srv-sse',
    name: 'sse-server',
    displayName: 'SSE Server',
    transport: 'sse',
    url: 'https://example.com/sse',
    enabled: true
  }
  const unauthenticatedOAuthServer: StoredCustomMcpServer = {
    ...remoteServer,
    id: 'srv-oauth-waiting',
    name: 'oauth-waiting',
    displayName: 'OAuth Waiting',
    oauth: {}
  }
  const authenticatedOAuthServer: StoredCustomMcpServer = {
    ...unauthenticatedOAuthServer,
    id: 'srv-oauth-ready',
    name: 'oauth-ready',
    displayName: 'OAuth Ready',
    oauthState: { tokens: { access_token: 'access', token_type: 'Bearer' } }
  }
  const bundledRouteCollision: StoredCustomMcpServer = {
    ...stdioServer,
    id: 'srv-reserved-route',
    name: 'chemistry',
    displayName: 'Other Chemistry'
  }
  const duplicateRouteA: StoredCustomMcpServer = {
    ...stdioServer,
    id: 'srv-duplicate-a',
    name: 'duplicate-mcp',
    displayName: 'Duplicate A'
  }
  const duplicateRouteB: StoredCustomMcpServer = {
    ...stdioServer,
    id: 'srv-duplicate-b',
    name: 'duplicate-mcp',
    displayName: 'Duplicate B'
  }

  it('returns enabled servers across all supported transports', () => {
    const connectors: StoredConnectors = {
      enabledIds: [],
      autoAllowIds: [],
      customMcpServers: [
        stdioServer,
        disabledServer,
        remoteServer,
        sseServer,
        unauthenticatedOAuthServer,
        authenticatedOAuthServer,
        bundledRouteCollision,
        duplicateRouteA,
        duplicateRouteB
      ]
    }

    expect(selectEnabledCustomServers(connectors)).toEqual([
      stdioServer,
      remoteServer,
      sseServer,
      authenticatedOAuthServer
    ])
  })

  it('returns an empty array when connectors is undefined', () => {
    expect(selectEnabledCustomServers(undefined)).toEqual([])
  })

  it('returns an empty array when there are no custom servers', () => {
    expect(selectEnabledCustomServers({ enabledIds: [], autoAllowIds: [] })).toEqual([])
  })

  it('keeps a persisted non-loopback HTTP server out of runtime discovery', () => {
    const insecureRemote: StoredCustomMcpServer = {
      ...remoteServer,
      url: 'http://example.com/mcp',
      headers: { Authorization: 'Bearer secret' }
    }

    expect(
      selectEnabledCustomServers({
        enabledIds: [],
        autoAllowIds: [],
        customMcpServers: [insecureRemote]
      })
    ).toEqual([])
  })

  it('fails closed when custom Connectors have duplicate names', () => {
    const first: StoredCustomMcpServer = {
      ...stdioServer,
      id: 'first',
      name: 'same-name',
      displayName: 'First'
    }
    const second: StoredCustomMcpServer = {
      ...stdioServer,
      id: 'second',
      name: 'same-name',
      displayName: 'Second'
    }

    expect(
      selectEnabledCustomServers({
        enabledIds: [],
        autoAllowIds: [],
        customMcpServers: [first, second]
      })
    ).toEqual([])
  })

  it('fails closed when encrypted credential records are only partially resolved', () => {
    const partialEnvironment: StoredCustomMcpServer = {
      ...stdioServer,
      id: 'partial-environment',
      name: 'partial-environment',
      displayName: 'Partial environment',
      envRefs: {
        API_TOKEN: 'enc:resolved',
        OPTIONAL_HOST_TOKEN: 'enc:unavailable'
      },
      env: { API_TOKEN: 'resolved-value' }
    }
    const partialHeaders: StoredCustomMcpServer = {
      ...remoteServer,
      id: 'partial-headers',
      name: 'partial-headers',
      displayName: 'Partial headers',
      headerRefs: {
        Authorization: 'enc:resolved',
        'X-API-Key': 'enc:unavailable'
      },
      headers: { Authorization: 'Bearer resolved-value' }
    }
    const partialOAuthClient: StoredCustomMcpServer = {
      ...authenticatedOAuthServer,
      id: 'partial-oauth-client',
      name: 'partial-oauth-client',
      displayName: 'Partial OAuth client',
      oauthClientSecretRef: 'enc:unavailable'
    }

    expect(
      selectEnabledCustomServers({
        enabledIds: [],
        autoAllowIds: [],
        customMcpServers: [partialEnvironment, partialHeaders, partialOAuthClient]
      })
    ).toEqual([])
  })

  it('fails closed for historical credential names that collide on the active platform', () => {
    const originalPlatform = process.platform
    Object.defineProperty(process, 'platform', { configurable: true, value: 'win32' })
    try {
      const ambiguousEnvironment: StoredCustomMcpServer = {
        ...stdioServer,
        id: 'ambiguous-environment',
        name: 'ambiguous-environment',
        env: { API_TOKEN: 'first', api_token: 'second' }
      }
      const ambiguousHeaders: StoredCustomMcpServer = {
        ...remoteServer,
        id: 'ambiguous-headers',
        name: 'ambiguous-headers',
        headers: { Authorization: 'first', authorization: 'second' }
      }

      expect(
        selectEnabledCustomServers({
          enabledIds: [],
          autoAllowIds: [],
          customMcpServers: [ambiguousEnvironment, ambiguousHeaders]
        })
      ).toEqual([])
    } finally {
      Object.defineProperty(process, 'platform', {
        configurable: true,
        value: originalPlatform
      })
    }
  })

  it('keeps case-distinct historical environment variables runnable on Unix', () => {
    const originalPlatform = process.platform
    Object.defineProperty(process, 'platform', { configurable: true, value: 'darwin' })
    try {
      const caseDistinctEnvironment: StoredCustomMcpServer = {
        ...stdioServer,
        id: 'case-distinct-environment',
        name: 'case-distinct-environment',
        env: { API_TOKEN: 'first', api_token: 'second' }
      }

      expect(
        selectEnabledCustomServers({
          enabledIds: [],
          autoAllowIds: [],
          customMcpServers: [caseDistinctEnvironment]
        })
      ).toEqual([caseDistinctEnvironment])
    } finally {
      Object.defineProperty(process, 'platform', {
        configurable: true,
        value: originalPlatform
      })
    }
  })

  it('ignores unresolved credential maps that are unused by the active transport', () => {
    const stdioWithStaleHeaders: StoredCustomMcpServer = {
      ...stdioServer,
      id: 'stdio-stale-headers',
      name: 'stdio-stale-headers',
      displayName: 'Stdio stale headers',
      headerRefs: { Authorization: 'enc:unavailable' }
    }
    const remoteWithStaleEnvironment: StoredCustomMcpServer = {
      ...remoteServer,
      id: 'remote-stale-environment',
      name: 'remote-stale-environment',
      displayName: 'Remote stale environment',
      envRefs: { API_TOKEN: 'enc:unavailable' }
    }

    expect(
      selectEnabledCustomServers({
        enabledIds: [],
        autoAllowIds: [],
        customMcpServers: [stdioWithStaleHeaders, remoteWithStaleEnvironment]
      })
    ).toEqual([stdioWithStaleHeaders, remoteWithStaleEnvironment])
  })

  it('fails closed for historical servers with credentials embedded in args or URLs', () => {
    const unsafeArguments: StoredCustomMcpServer = {
      ...stdioServer,
      id: 'unsafe-arguments',
      name: 'unsafe-arguments',
      displayName: 'Unsafe arguments',
      args: ['--api-key=legacy-plaintext-secret']
    }
    const unsafeUrl: StoredCustomMcpServer = {
      ...remoteServer,
      id: 'unsafe-url',
      name: 'unsafe-url',
      displayName: 'Unsafe URL',
      url: 'https://mcp.example.test?token=legacy-plaintext-secret'
    }

    expect(
      selectEnabledCustomServers({
        enabledIds: [],
        autoAllowIds: [],
        customMcpServers: [unsafeArguments, unsafeUrl]
      })
    ).toEqual([])
  })
})

it('does not infer authentication from authorization failures or unrelated prose', () => {
  expect(classifyCustomMcpFailure(new InvalidGrantError('refresh rejected'))).toBe(
    'unauthenticated'
  )
  expect(classifyCustomMcpFailure(new InvalidClientError('client registration rejected'))).toBe(
    'unavailable'
  )
  expect(classifyCustomMcpFailure(new Error('403 Forbidden'))).toBe('unavailable')
  expect(classifyCustomMcpFailure(new Error('Query contains 401 records'))).toBe('unavailable')
  expect(
    classifyCustomMcpFailure(Object.assign(new Error('HTTP request failed'), { status: 401 }))
  ).toBe('unauthenticated')
})

it('keeps business-tool authentication errors separate from MCP transport credentials', () => {
  expect(
    classifyCustomMcpFailure(
      new McpToolCallError('Authentication required: sign in to the data source')
    )
  ).toBe('unavailable')
})

it('recognizes JSON-RPC protocol errors as server responses, not transport failures', () => {
  expect(isJsonRpcProtocolError(new McpError(-32602, 'limit: expected integer; maximum 50'))).toBe(
    true
  )
  expect(isJsonRpcProtocolError(new McpError(-32601, 'Method not found'))).toBe(true)
  expect(isJsonRpcProtocolError(new McpError(-32603, 'Internal error'))).toBe(true)
  expect(isJsonRpcProtocolError(new McpError(-32700, 'Parse error'))).toBe(true)

  // Client-side transport failures keep the availability classification.
  expect(isJsonRpcProtocolError(new McpError(-32000, 'Connection closed'))).toBe(false)
  expect(isJsonRpcProtocolError(new McpError(-32001, 'Request timed out'))).toBe(false)
  expect(isJsonRpcProtocolError(new Error('fetch failed'))).toBe(false)
  expect(isJsonRpcProtocolError(new McpToolCallError('business failure'))).toBe(false)
  expect(isJsonRpcProtocolError('MCP error -32602')).toBe(false)
})
