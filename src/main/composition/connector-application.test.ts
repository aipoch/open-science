import { createRequire } from 'node:module'
import { createSkillApplicationModule, type SkillApplicationDeps } from '../skills/application'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import {
  APPLICATION_MODULE_DISPOSAL_BUDGET_MS,
  ApplicationModuleDisposalTimeoutError,
  composeApplicationRuntime
} from '../application-runtime'
import {
  createConnectorApplicationModule,
  type ConnectorApplicationDeps
} from './connector-application'

const { applicationLogError } = vi.hoisted(() => ({ applicationLogError: vi.fn() }))

vi.mock('@aipoch/diagnostics/node', async (importOriginal) => {
  const original = await importOriginal<typeof import('@aipoch/diagnostics/node')>()
  return {
    ...original,
    createLogger: (scope: string) => {
      const logger = original.createLogger(scope)
      return scope === 'connectors:application' ? { ...logger, error: applicationLogError } : logger
    }
  }
})

type TestDoubles = Record<string, ReturnType<typeof vi.fn>>

interface ConnectorApplicationHarness {
  settings: TestDoubles
  mcpClientManager: TestDoubles
  connectorApprovals: TestDoubles
  skillImportApprovals: TestDoubles
  deps: ConnectorApplicationDeps & SkillApplicationDeps
}

const createHarness = (): ConnectorApplicationHarness => {
  const settings = {
    getConnectors: vi.fn().mockResolvedValue({ customMcpServers: [] }),
    saveCustomServerOAuthState: vi.fn().mockResolvedValue(undefined),
    resolveDeviceOAuthCredential: vi.fn().mockResolvedValue(undefined),
    setCustomServerRuntimeProjectionProvider: vi.fn(),
    setCustomServerAuthenticator: vi.fn(),
    setDeviceCredentialAuthenticator: vi.fn(),
    previewSkillArchive: vi.fn(),
    importSkillArchiveBatch: vi.fn(),
    scanRepoSkills: vi.fn().mockResolvedValue({ skills: [] }),
    importSkill: vi.fn()
  }
  const mcpClientManager = {
    listTools: vi.fn().mockResolvedValue([]),
    call: vi.fn(),
    authenticate: vi.fn().mockResolvedValue(undefined),
    cancelAuthentication: vi.fn().mockResolvedValue(undefined),
    close: vi.fn().mockResolvedValue(undefined),
    closeAll: vi.fn().mockResolvedValue(undefined)
  }
  const connectorApprovals = {
    request: vi.fn().mockResolvedValue('once'),
    respond: vi.fn(),
    getPending: vi.fn().mockReturnValue(null),
    pauseSession: vi.fn(),
    resumeSession: vi.fn()
  }
  const skillImportApprovals = {
    createCancellationGuard: vi
      .fn()
      .mockReturnValue({ signal: new AbortController().signal, isCancelled: () => false }),
    createSessionCancellationGuard: vi
      .fn()
      .mockReturnValue({ signal: new AbortController().signal, isCancelled: () => false }),
    request: vi.fn(),
    respond: vi.fn(),
    replayPending: vi.fn(),
    beginSessionTurn: vi.fn(),
    endSessionTurn: vi.fn(),
    allowSessionTurnAttachment: vi.fn(),
    cancelSession: vi.fn(),
    cancelAll: vi.fn()
  }
  const deps: ConnectorApplicationDeps & SkillApplicationDeps = {
    settings: settings as unknown as ConnectorApplicationDeps['settings'] &
      SkillApplicationDeps['settings'],
    skillsDir: '/tmp/skills',
    openExternal: vi.fn(),
    notifyStatusChanged: vi.fn(),
    broadcastConnectorApproval: vi.fn(),
    replayConnectorApproval: vi.fn(),
    onConnectorApprovalSettled: vi.fn(),
    broadcastCredentialRequest: vi.fn(),
    replayCredentialRequest: vi.fn(),
    onCredentialRequestSettled: vi.fn(),
    broadcastSkillImportApproval: vi.fn(),
    onSkillImportSettled: vi.fn(),
    onSkillImportLifecycleSettled: vi.fn(),
    uploads: {} as SkillApplicationDeps['uploads'],
    fetchImpl: vi.fn() as unknown as typeof fetch,
    resolveApiKey: vi.fn(),
    canRequestCredential: vi.fn().mockReturnValue(true),
    resolveSpecialistProfile: vi.fn().mockResolvedValue(undefined),
    mcpClientManager: mcpClientManager as unknown as NonNullable<
      ConnectorApplicationDeps['mcpClientManager']
    >,
    connectorApprovals: connectorApprovals as unknown as NonNullable<
      ConnectorApplicationDeps['connectorApprovals']
    >,
    skillImportApprovals: skillImportApprovals as unknown as NonNullable<
      SkillApplicationDeps['skillImportApprovals']
    >
  }
  return { settings, mcpClientManager, connectorApprovals, skillImportApprovals, deps }
}

describe('Connector application composition', () => {
  beforeEach(() => applicationLogError.mockClear())

  it('records a safe close failure before blocked refresh draining exceeds the runtime budget', async () => {
    vi.useFakeTimers()
    const unhandledRejection = vi.fn()
    process.on('unhandledRejection', unhandledRejection)
    let finishRead!: () => void
    let refresh: Promise<void> | undefined
    let drain: Promise<void> | undefined
    try {
      const { settings, mcpClientManager, deps } = createHarness()
      settings.getConnectors.mockReturnValue(
        new Promise((resolve) => {
          finishRead = () => resolve({ enabledIds: [], autoAllowIds: [], customMcpServers: [] })
        })
      )
      const closeError = Object.assign(
        new Error('Bearer synthetic-secret; private research; /synthetic/private-path'),
        { code: 'ECONNRESET' }
      )
      mcpClientManager.closeAll.mockRejectedValue(closeError)
      const runtime = await composeApplicationRuntime(async (modules) => ({
        application: await modules.add(deps, createConnectorApplicationModule)
      }))
      const projection = runtime.interfaces.application.runtimeSettings
      refresh = projection.refresh()
      await vi.advanceTimersByTimeAsync(0)
      expect(settings.getConnectors).toHaveBeenCalledOnce()
      const notificationsBeforeDisposal = vi.mocked(deps.notifyStatusChanged).mock.calls.length
      let outerSettled = false
      const disposal = runtime.dispose().catch((error: unknown) => {
        outerSettled = true
        return error
      })
      await vi.advanceTimersByTimeAsync(0)
      drain = projection.dispose()

      expect(mcpClientManager.closeAll).toHaveBeenCalledOnce()
      expect(applicationLogError).toHaveBeenCalledExactlyOnceWith('MCP client shutdown failed', {
        errorCategory: 'network'
      })
      expect(JSON.stringify(applicationLogError.mock.calls)).not.toMatch(
        /synthetic-secret|private research|private-path|stack|message/
      )

      await vi.advanceTimersByTimeAsync(APPLICATION_MODULE_DISPOSAL_BUDGET_MS - 1)
      expect(outerSettled).toBe(false)
      await vi.advanceTimersByTimeAsync(1)
      const outcome = await disposal
      expect(outcome).toBeInstanceOf(AggregateError)
      const errors = (outcome as AggregateError).errors
      expect(errors).toHaveLength(1)
      expect(errors[0]).toBeInstanceOf(ApplicationModuleDisposalTimeoutError)
      expect(errors[0]).toMatchObject({ moduleName: 'connector-application' })

      finishRead()
      await Promise.all([refresh, drain])
      await vi.advanceTimersByTimeAsync(0)
      await projection.refreshCustomServer('after-disposal')

      expect(unhandledRejection).not.toHaveBeenCalled()
      expect(settings.getConnectors).toHaveBeenCalledOnce()
      expect(mcpClientManager.listTools).not.toHaveBeenCalled()
      expect(projection.isRefreshing()).toBe(false)
      expect(deps.notifyStatusChanged).toHaveBeenCalledTimes(notificationsBeforeDisposal)
      expect(applicationLogError).toHaveBeenCalledOnce()
    } finally {
      finishRead?.()
      await Promise.all([refresh, drain])
      process.off('unhandledRejection', unhandledRejection)
      vi.useRealTimers()
    }
  })

  it.each([false, true])(
    'closes clients immediately and drains refreshes when disposal close fails: %s',
    async (closeFails) => {
      const { settings, mcpClientManager, deps } = createHarness()
      let finishRead!: () => void
      settings.getConnectors.mockReturnValue(
        new Promise((resolve) => {
          finishRead = () => resolve({ enabledIds: [], autoAllowIds: [], customMcpServers: [] })
        })
      )
      const closeError = new Error('client close failed')
      if (closeFails) mcpClientManager.closeAll.mockRejectedValue(closeError)
      const module = await createConnectorApplicationModule(deps)
      const projection = module.capability.runtimeSettings
      const refresh = projection.refresh()
      await vi.waitFor(() => expect(settings.getConnectors).toHaveBeenCalledOnce())
      const queued = projection.refresh()
      const notificationsBeforeDisposal = vi.mocked(deps.notifyStatusChanged).mock.calls.length
      let settled = false
      const disposal = Promise.resolve(module.dispose!()).then(
        () => {
          settled = true
          return undefined
        },
        (error: unknown) => {
          settled = true
          return error
        }
      )

      await vi.waitFor(() => expect(mcpClientManager.closeAll).toHaveBeenCalledOnce())
      expect(settled).toBe(false)
      await projection.refreshCustomServer('later-id')
      finishRead()
      await Promise.all([refresh, queued])

      expect(await disposal).toBe(closeFails ? closeError : undefined)
      if (closeFails) expect(applicationLogError).toHaveBeenCalledOnce()
      else expect(applicationLogError).not.toHaveBeenCalled()
      expect(settings.getConnectors).toHaveBeenCalledOnce()
      expect(mcpClientManager.listTools).not.toHaveBeenCalled()
      expect(projection.current()).toBeUndefined()
      expect(projection.isRefreshing()).toBe(false)
      expect(deps.notifyStatusChanged).toHaveBeenCalledTimes(notificationsBeforeDisposal)
    }
  )

  it('reuses fakes and closes the MCP manager through runtime disposal', async () => {
    const { settings, mcpClientManager, connectorApprovals, deps } = createHarness()
    const runtime = await composeApplicationRuntime(async (modules) => ({
      application: await modules.add(deps, createConnectorApplicationModule)
    }))
    const application = runtime.interfaces.application

    expect(application.mcpClientManager).toBe(mcpClientManager)
    expect(application.connectorApprovals).toBe(connectorApprovals)
    expect(application.connectorService).toBeDefined()
    expect(application.runtimeSettings).toBeDefined()
    expect(settings.setCustomServerRuntimeProjectionProvider).toHaveBeenCalledOnce()
    expect(settings.setCustomServerAuthenticator).toHaveBeenCalledOnce()
    expect(settings.setDeviceCredentialAuthenticator).toHaveBeenCalledOnce()

    await runtime.dispose()
    expect(mcpClientManager.closeAll).toHaveBeenCalledOnce()
  })

  it('fails closed before OAuth authentication when the client secret cannot be decrypted', async () => {
    const { settings, mcpClientManager, deps } = createHarness()
    settings.getConnectors.mockResolvedValue({
      customMcpServers: [
        {
          id: 'oauth-incomplete',
          name: 'oauth-incomplete',
          displayName: 'OAuth incomplete',
          transport: 'streamable_http',
          url: 'https://mcp.example.test',
          enabled: false,
          oauth: {
            authorizationServerUrl: 'https://auth.example.test',
            clientId: 'registered-client'
          },
          oauthClientSecretRef: 'enc:unavailable'
        }
      ]
    })
    const module = await createConnectorApplicationModule(deps)
    const authenticate = settings.setCustomServerAuthenticator.mock.calls[0][0] as (
      serverId: string
    ) => Promise<void>

    await expect(authenticate('oauth-incomplete')).rejects.toThrow(/credential_unavailable/)
    expect(mcpClientManager.authenticate).not.toHaveBeenCalled()

    await module.dispose?.()
  })

  it('uses the device OAuth credential transport during authentication', async () => {
    const { settings, mcpClientManager, deps } = createHarness()
    settings.resolveDeviceOAuthCredential.mockResolvedValue({
      id: 'shared-oauth',
      resourceUri: 'https://mcp.example.test/',
      transport: 'sse',
      oauth: { scopes: ['read'] },
      hasClientSecret: false
    })
    const module = await createConnectorApplicationModule(deps)
    const authenticate = settings.setDeviceCredentialAuthenticator.mock.calls[0][0] as (
      credentialId: string
    ) => Promise<void>

    await authenticate('shared-oauth')

    expect(mcpClientManager.authenticate).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'credential:shared-oauth',
        transport: 'sse',
        url: 'https://mcp.example.test/'
      })
    )
    expect(mcpClientManager.close).toHaveBeenCalledWith('credential:shared-oauth')

    await module.dispose?.()
  })

  it('fails closed before device OAuth authentication when its client secret cannot be decrypted', async () => {
    const { settings, mcpClientManager, deps } = createHarness()
    settings.resolveDeviceOAuthCredential.mockResolvedValue({
      id: 'shared-oauth',
      resourceUri: 'https://mcp.example.test/',
      transport: 'streamable_http',
      oauth: {
        authorizationServerUrl: 'https://auth.example.test/',
        clientId: 'registered-client'
      },
      hasClientSecret: true
    })
    const module = await createConnectorApplicationModule(deps)
    const authenticate = settings.setDeviceCredentialAuthenticator.mock.calls[0][0] as (
      credentialId: string
    ) => Promise<void>

    await expect(authenticate('shared-oauth')).rejects.toThrow(/credential_unavailable/)
    expect(mcpClientManager.authenticate).not.toHaveBeenCalled()

    await module.dispose?.()
  })

  it.each(['rejected', 'expired'] as const)(
    'keeps %s approval out of Notebook error codes',
    async (state) => {
      const { settings, deps } = createHarness()
      settings.getConnectors.mockResolvedValue({
        enabledIds: [],
        autoAllowIds: [],
        askToolIds: ['pubmed/search_articles']
      })
      const module = await createConnectorApplicationModule({
        ...deps,
        connectorApprovals: undefined
      })
      vi.useFakeTimers()
      try {
        await module.capability.runtimeSettings.refresh()
        const service = module.capability.connectorService
        const result = service.call(
          'pubmed',
          'search_articles',
          { query: 'sleep' },
          { origin: 'internal' }
        )
        const failure = result.catch((error: unknown) => error)
        await vi.waitFor(() => expect(deps.broadcastConnectorApproval).toHaveBeenCalledOnce())
        const [[{ id }]] = vi.mocked(deps.broadcastConnectorApproval).mock.calls
        if (state === 'expired') await vi.runOnlyPendingTimersAsync()
        else module.capability.connectorApprovals.respond(id, 'deny')
        const error = await failure
        expect(error).toMatchObject({ category: 'user_denied' })
        expect(service.errorCategory(error)).toBeUndefined()
        expect(deps.onConnectorApprovalSettled).toHaveBeenCalledWith(id, state)
        expect(module.capability.connectorApprovals.getPending(id)).toBeNull()
        expect(deps.fetchImpl).not.toHaveBeenCalled()
      } finally {
        vi.useRealTimers()
        await module.dispose?.()
      }
    }
  )

  it('captures the immutable custom Connector target and full arguments for approval', async () => {
    const { settings, mcpClientManager, connectorApprovals, deps } = createHarness()
    settings.getConnectors.mockResolvedValue({
      enabledIds: [],
      autoAllowIds: [],
      askToolIds: ['stable-server/lookup'],
      customMcpServers: [
        {
          id: 'server-id',
          name: 'stable-server',
          displayName: 'Duplicate label',
          transport: 'streamable_http',
          url: 'https://mcp.example.test/path',
          enabled: true
        }
      ]
    })
    mcpClientManager.listTools.mockResolvedValue([
      { name: 'lookup', description: 'Look up a record', inputSchema: { type: 'object' } }
    ])
    mcpClientManager.call.mockResolvedValue({ ok: true })
    const module = await createConnectorApplicationModule(deps)
    await module.capability.runtimeSettings.refresh()
    const args = { query: 'x'.repeat(400) }

    await module.capability.connectorService.call('stable-server', 'lookup', args, {
      origin: 'internal'
    })

    expect(connectorApprovals.request).toHaveBeenCalledWith(
      expect.objectContaining({
        connectorId: 'server-id',
        connectorName: 'stable-server',
        displayName: 'Duplicate label',
        transport: 'streamable_http',
        target: 'https://mcp.example.test',
        argsJson: JSON.stringify(args)
      }),
      undefined
    )
    await module.dispose?.()
  })

  it('bounds oversized approval arguments before broadcasting them', async () => {
    const { settings, mcpClientManager, connectorApprovals, deps } = createHarness()
    settings.getConnectors.mockResolvedValue({
      enabledIds: [],
      autoAllowIds: [],
      askToolIds: ['stable-server/lookup'],
      customMcpServers: [
        {
          id: 'server-id',
          name: 'stable-server',
          displayName: 'Stable server',
          transport: 'streamable_http',
          url: 'https://mcp.example.test/path',
          enabled: true
        }
      ]
    })
    mcpClientManager.listTools.mockResolvedValue([
      { name: 'lookup', description: 'Look up a record', inputSchema: { type: 'object' } }
    ])
    mcpClientManager.call.mockResolvedValue({ ok: true })
    const module = await createConnectorApplicationModule(deps)
    await module.capability.runtimeSettings.refresh()
    const args = { query: 'x'.repeat(70_000) }

    await module.capability.connectorService.call('stable-server', 'lookup', args, {
      origin: 'internal'
    })

    const request = connectorApprovals.request.mock.calls[0][0]
    expect(request.argsJson?.length).toBeLessThan(JSON.stringify(args).length)
    expect(request.argsJsonTruncated).toBe(true)
    await module.dispose?.()
  })

  it('forwards the conversation cancellation signal to GitHub scanning', async () => {
    const { settings, skillImportApprovals, deps } = createHarness()
    const controller = new AbortController()
    skillImportApprovals.createSessionCancellationGuard.mockReturnValue({
      signal: controller.signal,
      isCancelled: () => false
    })
    const runtime = await composeApplicationRuntime(async (modules) => ({
      application: await modules.add(deps, createSkillApplicationModule)
    }))

    await expect(
      runtime.interfaces.application.skillImporter.request({
        sessionId: 'session-1',
        githubUrl: 'https://github.com/acme/skills'
      })
    ).rejects.toThrow('No importable Skills were found')
    expect(settings.scanRepoSkills).toHaveBeenCalledWith(
      { repo: 'https://github.com/acme/skills' },
      expect.any(AbortSignal)
    )
    const forwardedSignal = settings.scanRepoSkills.mock.calls[0][1] as AbortSignal
    expect(forwardedSignal.aborted).toBe(false)
    controller.abort()
    expect(forwardedSignal.aborted).toBe(true)

    await runtime.dispose()
    expect(skillImportApprovals.cancelAll).toHaveBeenCalledOnce()
  })

  it('runs anonymous OpenAlex calls when no local credential owner is available', async () => {
    const { deps } = createHarness()
    vi.mocked(deps.canRequestCredential).mockReturnValue(false)
    vi.mocked(deps.fetchImpl).mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ meta: { count: 0 }, results: [] })
    } as Response)
    const module = await createConnectorApplicationModule(deps)

    await expect(
      module.capability.connectorService.call(
        'literature',
        'openalex_search_works',
        { query: 'CRISPR', max_records: 1 },
        { origin: 'internal' }
      )
    ).resolves.toMatchObject({ n_records_returned: 0 })
    expect(deps.broadcastCredentialRequest).not.toHaveBeenCalled()
    expect(deps.fetchImpl).toHaveBeenCalledOnce()
    const headers = new Headers(vi.mocked(deps.fetchImpl).mock.calls[0][1]?.headers)
    expect(headers.get('user-agent')).toBe(
      'Mozilla/5.0 (compatible; Open-Science/1.0; +https://github.com/aipoch/open-science)'
    )

    await module.dispose?.()
  })

  it('keeps dispatching after declining OpenAlex without prompting again in that session', async () => {
    const { deps, settings } = createHarness()
    const fetchImpl = vi.mocked(deps.fetchImpl)
    fetchImpl.mockImplementation(
      async () => new Response('{}', { status: 429, headers: { 'Retry-After': '3600' } })
    )
    const module = await createConnectorApplicationModule(deps)
    vi.mocked(deps.broadcastCredentialRequest).mockImplementation((request) => {
      module.capability.credentialRequests.respond(request.id, false)
    })
    const call = (sessionId: string): Promise<unknown> =>
      module.capability.connectorService.call(
        'literature',
        'openalex_search_works',
        { query: 'CRISPR', max_records: 1 },
        { origin: 'agent', sessionId }
      )
    try {
      await expect(call('session-1')).rejects.toMatchObject({ status: 429 })
      await expect(call('session-1')).rejects.toMatchObject({ status: 429 })
      expect(fetchImpl).toHaveBeenCalledTimes(2)
      expect(deps.broadcastCredentialRequest).toHaveBeenCalledOnce()
      expect(deps.onCredentialRequestSettled).toHaveBeenCalledOnce()
      expect(module.capability.credentialRequests.hasPendingForSession('session-1')).toBe(false)

      await expect(call('session-2')).rejects.toMatchObject({ status: 429 })
      expect(deps.broadcastCredentialRequest).toHaveBeenCalledTimes(2)

      fetchImpl.mockImplementation(
        async () => new Response(JSON.stringify({ meta: { count: 0 }, results: [] }))
      )
      await expect(call('session-1')).resolves.toMatchObject({ n_records_returned: 0 })
      expect(new URL(String(fetchImpl.mock.lastCall?.[0])).searchParams.has('api_key')).toBe(false)

      settings.getConnectors.mockResolvedValue({ openAlexApiKeyRef: 'saved-ref' })
      vi.mocked(deps.resolveApiKey).mockImplementation((ref) =>
        ref === 'saved-ref' ? 'manually-saved-key' : undefined
      )
      await expect(call('session-1')).resolves.toMatchObject({ n_records_returned: 0 })
      expect(new URL(String(fetchImpl.mock.lastCall?.[0])).searchParams.get('api_key')).toBe(
        'manually-saved-key'
      )
      expect(deps.broadcastCredentialRequest).toHaveBeenCalledTimes(2)
    } finally {
      await module.dispose?.()
    }
  })

  it('closes the MCP manager when construction fails before runtime ownership', async () => {
    const { settings, mcpClientManager, deps } = createHarness()
    const failure = new Error('settings projection registration failed')
    settings.setCustomServerRuntimeProjectionProvider.mockImplementationOnce(() => {
      throw failure
    })

    await expect(createConnectorApplicationModule(deps)).rejects.toBe(failure)

    expect(mcpClientManager.closeAll).toHaveBeenCalledOnce()
  })
})

it('passes the opaque MCP guard back to the existing Settings compare-before-write contract', async () => {
  // The installed Connector package uses the SDK's CommonJS client.
  const { Client } = createRequire(import.meta.url)(
    '@modelcontextprotocol/sdk/client/index.js'
  ) as typeof import('@modelcontextprotocol/sdk/client/index.js')
  const { toCustomMcpConfig } = await import('../connectors/custom-mcp-config')
  const { settings, deps } = createHarness()
  const state = { tokens: { access_token: 'fixture', token_type: 'Bearer' } }
  vi.spyOn(Client.prototype, 'connect').mockImplementation(async (transport) => {
    const provider = (
      transport as unknown as {
        _authProvider: import('@aipoch/connector-mcp-client').PersistentOAuthClientProvider
      }
    )._authProvider
    await provider.saveTokens(state.tokens)
  })
  vi.spyOn(Client.prototype, 'listTools').mockResolvedValue({ tools: [] })
  const module = await createConnectorApplicationModule({ ...deps, mcpClientManager: undefined })
  const application = module.capability
  const config = toCustomMcpConfig({
    id: 'guarded',
    name: 'guarded',
    displayName: 'Guarded',
    enabled: true,
    transport: 'streamable_http',
    url: 'https://example.test/mcp',
    oauth: {},
    oauthClientSecretRef: 'enc:fixture'
  })
  try {
    await application.mcpClientManager.listTools(config)
    expect(settings.saveCustomServerOAuthState).toHaveBeenCalledWith(
      'guarded',
      state,
      config.persistenceGuard!.configurationFingerprint,
      'enc:fixture'
    )
  } finally {
    await module.dispose?.()
    vi.restoreAllMocks()
  }
})
