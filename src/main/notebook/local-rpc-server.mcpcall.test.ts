import { ParserEngine } from '@aipoch/connector-core'
import { auditConnectorFetch } from '../connectors/request-audit'
import type { ComputeHost } from '@aipoch/compute'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AgentComputeService } from '../compute/agent-compute-service'
import { ComputeService } from '../compute/compute-service'
import type { ComputeHostRepository } from '../compute/repository'
import { builtinConnectorRegistry } from '../connectors/registry'
import { ConnectorService } from '../connectors/service'
import { NotebookLocalRpcServer } from './local-rpc-server'

import type { SpecialistView } from '../../shared/specialist'

const fakeConnector = {
  call: async (s: string, m: string, a: Record<string, unknown>) => ({ s, m, a })
}
let server: NotebookLocalRpcServer | undefined
const sessionConnection = (
  target: NotebookLocalRpcServer,
  sessionId = 's-42',
  projectId = 'project-1'
): ReturnType<NotebookLocalRpcServer['issueSessionConnection']> =>
  target.issueSessionConnection(sessionId, projectId, `root-frame-${sessionId}`)

afterEach(async () => {
  await server?.close()
  server = undefined
})

describe('mcpCall RPC', () => {
  it('keeps Settings management outside the Notebook local RPC surface', async () => {
    server = new NotebookLocalRpcServer({ execute: async () => ({}) } as never, {
      transport: 'tcp'
    })
    const { endpoint, token } = await sessionConnection(server)
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ method: 'settingsCall', params: { workspaceCwd: process.cwd() } })
    })

    expect(response.status).toBe(404)
    await expect(response.json()).resolves.toEqual({
      error: 'Unknown notebook RPC method: settingsCall'
    })
  })

  it('rejects privileged calls made with the server-wide bootstrap token', async () => {
    server = new NotebookLocalRpcServer({ execute: async () => ({}) } as never, {
      transport: 'tcp',
      connectorService: fakeConnector as never
    })
    const { endpoint, token } = await server.ensureStarted()
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        method: 'mcpCall',
        params: { server: 'chemistry', method: 'pubchem_get_properties', args: {} }
      })
    })

    expect(res.status).toBe(401)
    await expect(res.json()).resolves.toEqual({
      error: 'A session-bound notebook RPC token is required.'
    })
  })

  it('issues a scoped control connection without invalidating the Agent session connection', async () => {
    server = new NotebookLocalRpcServer({ execute: async () => ({}) } as never, {
      transport: 'tcp',
      connectorService: fakeConnector as never
    })
    const agentConnection = await sessionConnection(server)
    const controlConnection = await server.issueControlConnection(
      's-42',
      'project-1',
      'root-frame-s-42'
    )
    const callMcp = (token: string): Promise<Response> =>
      fetch(controlConnection.endpoint, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          method: 'mcpCall',
          params: { server: 'pubmed', method: 'search_articles', args: {} }
        })
      })

    await expect((await callMcp(controlConnection.token)).json()).resolves.toEqual({
      result: { s: 'pubmed', m: 'search_articles', a: {} }
    })
    await expect((await callMcp(agentConnection.token)).json()).resolves.toEqual({
      result: { s: 'pubmed', m: 'search_articles', a: {} }
    })

    const disallowed = await fetch(controlConnection.endpoint, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${controlConnection.token}`,
        'content-type': 'application/json'
      },
      body: JSON.stringify({ method: 'state', params: { sessionId: 's-42' } })
    })
    expect(disallowed.status).toBe(403)

    controlConnection.release()
    const revoked = await callMcp(controlConnection.token)
    expect(revoked.status).toBe(401)
  })

  it('audits each connector result once with the original control run and no payload', async () => {
    const record = vi.fn()
    const call = vi
      .fn()
      .mockImplementationOnce(async () => {
        const send = auditConnectorFetch(async () => new Response())
        await send('https://first.test/private?q=private')
        await send(new Request('https://second.test/?token=private'))
        for (let i = 0; i < 18; i++) await send(`https://repeat.test/private?id=${i}`)
        return { content: 'private' }
      })
      .mockResolvedValueOnce({ isError: true })
      .mockRejectedValueOnce(new Error('private'))
      .mockRejectedValueOnce(Object.assign(new Error('private'), { name: 'TimeoutError' }))
    server = new NotebookLocalRpcServer({} as never, {
      transport: 'tcp',
      connectorService: { call },
      networkAudit: { record }
    })
    const conn = await server.issueControlConnection('session', 'project', 'frame')
    const run = conn.beginControlInvocation({
      turnId: 'turn',
      controlInvocationGeneration: 1,
      toolInvocationId: 'run',
      networkMode: 'strict'
    })
    run()
    const next = conn.beginControlInvocation({
      turnId: 'next',
      controlInvocationGeneration: 2,
      toolInvocationId: 'next-run',
      networkMode: 'relaxed'
    })
    const nonces = [run.nonce, next.nonce, undefined, next.nonce]
    for (const [i, nonce] of nonces.entries()) {
      const res = await fetch(conn.endpoint, {
        method: 'POST',
        headers: {
          authorization: 'Bearer ' + conn.token,
          ...(nonce ? { 'x-open-science-control-invocation': nonce } : {})
        },
        body: JSON.stringify({
          method: 'mcpCall',
          params: {
            projectId: 'forged',
            sessionId: 'forged',
            notebookRunId: 'forged',
            networkMode: 'relaxed',
            server: 'pubmed',
            method: 'search_articles',
            args: { q: 'private' }
          }
        })
      })
      expect(res.ok).toBe(i < 2)
    }
    const entries = record.mock.calls.map(([entry]) => entry)
    expect(entries.map((r) => r.outcome)).toEqual(['completed', 'completed', 'failed', 'timeout'])
    expect(entries[1]).toMatchObject({ notebookRunId: 'next-run', mode: 'relaxed' })
    expect(entries[0]).toMatchObject({
      source: 'connector',
      actor: 'notebook',
      httpAddresses: [
        'https://first.test',
        'https://second.test',
        ...Array(14).fill('https://repeat.test')
      ],
      httpAddressesOmitted: 4,
      connector: 'pubmed',
      tool: 'search_articles',
      sessionId: 'session',
      projectId: 'project',
      notebookRunId: 'run',
      mode: 'strict'
    })
    expect(entries[2].notebookRunId).toBeUndefined()
    expect(entries[1].httpAddressesOmitted).toBeUndefined()
    expect(entries[2].mode).toBeUndefined()
    expect(JSON.stringify(entries)).not.toMatch(/private|forged/)
  })
  it('routes mcpCall to the connector service', async () => {
    server = new NotebookLocalRpcServer({ execute: async () => ({}) } as never, {
      transport: 'tcp',
      connectorService: fakeConnector as never
    })
    const { endpoint, token } = await sessionConnection(server)
    const res = await fetch(`${endpoint}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        method: 'mcpCall',
        params: { server: 'chemistry', method: 'pubchem_get_properties', args: { cids: [1] } }
      })
    })
    expect(await res.json()).toEqual({
      result: { s: 'chemistry', m: 'pubchem_get_properties', a: { cids: [1] } }
    })
  })

  it('rejects a tool name passed as the server without reporting a Specialist permission denial', async () => {
    const specialist: SpecialistView = {
      id: 'literature-specialist',
      name: 'Literature Specialist',
      description: '',
      systemPrompt: '',
      enabled: true,
      capabilityMode: 'selected',
      fullAccess: { excludedSkillIds: [], excludedConnectorIds: [], connectorTools: [] },
      selectedCapabilities: {
        skillIds: [],
        connectorIds: ['literature'],
        connectorTools: []
      },
      revision: 1
    }
    const connectorService = new ConnectorService({
      registry: builtinConnectorRegistry,
      getConnectors: () => ({ enabledIds: [], autoAllowIds: [] }),
      resolveApiKey: () => undefined,
      resolveSpecialistProfile: async () => specialist
    })
    server = new NotebookLocalRpcServer({ execute: async () => ({}) } as never, {
      transport: 'tcp',
      connectorService
    })
    server.registerSessionSpecialist('s-42', specialist.id)
    const { endpoint, token } = await sessionConnection(server)

    const response = await fetch(endpoint, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        method: 'mcpCall',
        params: {
          server: 'openalex_search_works',
          method: { query: 'osimertinib EGFR T790M resistance NSCLC' }
        }
      })
    })

    expect(response.status).toBe(400)
    await expect(response.json()).resolves.toEqual({
      error: 'mcpCall requires string server and method names.'
    })
  })

  it.each([
    { cause: 'request deadline', outcome: 'timeout', message: /request timed out/ },
    { cause: 'total deadline', outcome: 'timeout', message: /exceeded the .* total deadline/ },
    { cause: 'client disconnect', outcome: 'cancelled' },
    { cause: 'HTTP failure', outcome: 'failed', message: /HTTP 404/ }
  ])('audits a bundled connector $cause as $outcome', async ({ cause, outcome, message }) => {
    const record = vi.fn()
    const fetchImpl = vi.fn<typeof fetch>(async (_input, init) => {
      if (cause === 'HTTP failure') return new Response(null, { status: 404 })
      const signal = init!.signal!
      return new Promise<Response>((_, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true })
      })
    })
    const connectorService = new ConnectorService({
      registry: builtinConnectorRegistry,
      getConnectors: () => ({ enabledIds: ['structures'], autoAllowIds: ['structures'] }),
      resolveApiKey: () => undefined,
      engine: new ParserEngine({
        fetchImpl,
        timeoutMs: cause === 'request deadline' ? 10 : 10_000,
        totalTimeoutMs: cause === 'total deadline' ? 10 : 10_000,
        retries: 0
      })
    })
    server = new NotebookLocalRpcServer({} as never, {
      transport: 'tcp',
      connectorService,
      readAuditNetworkMode: async () => 'strict',
      networkAudit: { record }
    })
    const { endpoint, token } = await sessionConnection(server)
    const disconnect = new AbortController()
    const request = fetch(endpoint, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        method: 'mcpCall',
        params: {
          auditActor: 'notebook',
          networkMode: 'relaxed',
          server: 'structures',
          method: 'omnipath_query_regulation',
          args: { accession: 'P00533', direction: 'upstream' }
        }
      }),
      signal: disconnect.signal
    })
    if (message) {
      const response = await request
      expect(response.ok).toBe(false)
      expect((await response.json()).error).toMatch(message)
    } else {
      await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledOnce())
      disconnect.abort()
      await expect(request).rejects.toThrow()
      await vi.waitFor(() => expect(fetchImpl.mock.calls[0][1]?.signal?.aborted).toBe(true))
    }
    await vi.waitFor(() =>
      expect(record).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ actor: 'agent', mode: 'strict', outcome })
      )
    )
  })

  it('uses the session-bound owner and ignores forged RPC owner fields', async () => {
    let seenContext: { sessionId?: string; projectId?: string } | undefined
    const capturing = {
      call: async (
        _s: string,
        _m: string,
        _a: Record<string, unknown>,
        context?: { sessionId?: string; projectId?: string }
      ) => {
        seenContext = context
        return { ok: true }
      }
    }
    server = new NotebookLocalRpcServer({ execute: async () => ({}) } as never, {
      transport: 'tcp',
      connectorService: capturing as never
    })
    const { endpoint, token } = await sessionConnection(server)
    await fetch(`${endpoint}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        method: 'mcpCall',
        params: {
          server: 'molecule',
          method: 'preview_molecule',
          args: {},
          sessionId: 'forged-session',
          projectId: 'forged-project'
        }
      })
    })
    expect(seenContext).toEqual({
      sessionId: 's-42',
      projectId: 'project-1',
      origin: 'agent'
    })
  })

  it('uses the registered Specialist scope rather than RPC-supplied identity data', async () => {
    let seenContext:
      | {
          sessionId?: string
          projectId?: string
          origin?: 'agent' | 'internal'
          specialistId?: string
        }
      | undefined
    const capturing = {
      call: async (
        _s: string,
        _m: string,
        _a: Record<string, unknown>,
        context?: {
          sessionId?: string
          projectId?: string
          origin?: 'agent' | 'internal'
          specialistId?: string
        }
      ) => {
        seenContext = context
        return { ok: true }
      }
    }
    server = new NotebookLocalRpcServer({ execute: async () => ({}) } as never, {
      transport: 'tcp',
      connectorService: capturing
    })
    server.registerSessionSpecialist('real-session', 'specialist-1')
    server.registerSessionAlias('notebook-session', 'real-session')
    const { endpoint, token } = await sessionConnection(server, 'notebook-session', 'project-1')
    await fetch(endpoint, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        method: 'mcpCall',
        params: {
          server: 'molecule',
          method: 'preview_molecule',
          args: {},
          sessionId: 'notebook-session',
          specialistId: 'forged-specialist'
        }
      })
    })
    expect(seenContext).toEqual({
      sessionId: 'real-session',
      projectId: 'project-1',
      origin: 'agent',
      specialistId: 'specialist-1'
    })
  })
})

describe('computeCall RPC', () => {
  it.each([
    {
      operation: 'call_command',
      params: { op: 'call_command', provider_id: 'ssh:cluster', cmd: 'true', intent: 'test' },
      serviceMethod: 'callCommand',
      signalIndex: 6
    },
    {
      operation: 'download',
      params: { op: 'download', provider_id: 'ssh:cluster', remote_path: '/tmp/result.csv' },
      serviceMethod: 'download',
      signalIndex: 4
    },
    {
      operation: 'submit_job',
      params: {
        op: 'submit_job',
        provider_id: 'ssh:cluster',
        intent: 'test',
        command: 'true'
      },
      serviceMethod: 'submitJob',
      signalIndex: 5
    }
  ] as const)(
    'aborts a pending $operation when the RPC client disconnects',
    async ({ params, serviceMethod, signalIndex }) => {
      let observedSignal: AbortSignal | undefined
      let markCallStarted!: () => void
      let releaseCall!: (value: Record<string, never>) => void
      const callStarted = new Promise<void>((resolve) => {
        markCallStarted = resolve
      })
      const callPending = new Promise<Record<string, never>>((resolve) => {
        releaseCall = resolve
      })
      const fakeCompute = {
        [serviceMethod]: async (...args: unknown[]) => {
          observedSignal = args[signalIndex] as AbortSignal | undefined
          markCallStarted()
          return callPending
        }
      }
      server = new NotebookLocalRpcServer({ execute: async () => ({}) } as never, {
        transport: 'tcp',
        computeService: fakeCompute as never
      })
      const { endpoint, token } = await sessionConnection(server)
      const disconnect = new AbortController()
      const request = fetch(endpoint, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ method: 'computeCall', params }),
        signal: disconnect.signal
      })

      await callStarted
      disconnect.abort()
      try {
        await expect(request).rejects.toThrow()
        expect(observedSignal).toBeInstanceOf(AbortSignal)
        await vi.waitFor(() => expect(observedSignal?.aborted).toBe(true))
      } finally {
        releaseCall({})
      }
    }
  )

  it('uses the Session admission facade for discovery and guessed provider calls', async () => {
    const callCommand = vi.fn(async () => ({}))
    const raw = {
      list: async () => [
        {
          providerId: 'ssh:enabled',
          displayName: 'Enabled',
          shape: 'direct_ssh',
          probeResult: undefined
        },
        {
          providerId: 'ssh:hidden',
          displayName: 'Hidden',
          shape: 'direct_ssh',
          probeResult: undefined
        }
      ],
      listExternalTargets: async () => [],
      callCommand
    }
    const admitted = new AgentComputeService(raw as never, {
      getEnabled: () => ['ssh:enabled'],
      getSelected: () => ['ssh:enabled', 'ssh:hidden']
    })
    server = new NotebookLocalRpcServer({ execute: async () => ({}) } as never, {
      transport: 'tcp',
      computeService: admitted
    })
    const { endpoint, token } = await sessionConnection(server)
    const invoke = (params: Record<string, unknown>): Promise<Response> =>
      fetch(endpoint, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ method: 'computeCall', params })
      })

    const catalog = await invoke({ op: 'list_hosts' })
    await expect(catalog.json()).resolves.toEqual({
      result: [
        {
          provider_id: 'ssh:enabled',
          display_name: 'Enabled',
          shape: 'direct_ssh',
          execution_mode: 'direct_ssh',
          status: 'not_probed',
          role: 'selected'
        }
      ]
    })

    const guessed = await invoke({
      op: 'call_command',
      provider_id: 'ssh:hidden',
      cmd: 'true',
      intent: 'guess'
    })
    expect(guessed.status).toBe(500)
    await expect(guessed.json()).resolves.toEqual({
      error: 'Compute Host is unavailable for this Session.'
    })
    expect(callCommand).not.toHaveBeenCalled()
  })

  it('routes call_command for an Available Compute Host', async () => {
    const fakeResult = { exit_code: 0, stdout: 'hello', stderr: '', truncated: false }
    const fakeCompute = {
      callCommand: async (
        context: { sessionId: string; projectId: string },
        providerId: string,
        cmd: string,
        intent: string,
        loginShell: boolean,
        timeoutSeconds?: number
      ) => ({
        ...fakeResult,
        _args: { providerId, cmd, intent, loginShell, timeoutSeconds, context }
      }),
      listCompute: () => ['ssh:preferred-elsewhere']
    }
    server = new NotebookLocalRpcServer({ execute: async () => ({}) } as never, {
      transport: 'tcp',
      computeService: fakeCompute as never
    })
    const { endpoint, token } = await sessionConnection(server)
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        method: 'computeCall',
        params: {
          op: 'call_command',
          provider_id: 'ssh:biowulf',
          cmd: 'echo hi',
          intent: 'test',
          login_shell: true,
          timeout_seconds: 30,
          session_id: 'forged-session',
          project_id: 'forged-project'
        }
      })
    })
    const body = (await res.json()) as {
      result: { exit_code: number; stdout: string; _args: Record<string, unknown> }
    }
    expect(res.status).toBe(200)
    expect(body.result.exit_code).toBe(0)
    expect(body.result.stdout).toBe('hello')
    expect(body.result._args.providerId).toBe('ssh:biowulf')
    expect(body.result._args.loginShell).toBe(true)
    expect(body.result._args.timeoutSeconds).toBe(30)
    expect(body.result._args.context).toEqual({
      sessionId: 's-42',
      projectId: 'project-1'
    })
  })

  it('returns 401 without Bearer token', async () => {
    server = new NotebookLocalRpcServer({ execute: async () => ({}) } as never, {
      transport: 'tcp',
      computeService: {} as never
    })
    const { endpoint } = await sessionConnection(server)
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ method: 'computeCall', params: { op: 'call_command' } })
    })
    expect(res.status).toBe(401)
  })

  it('returns 500 when compute service is not configured', async () => {
    server = new NotebookLocalRpcServer({ execute: async () => ({}) } as never, {
      transport: 'tcp'
    })
    const { endpoint, token } = await sessionConnection(server)
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ method: 'computeCall', params: { op: 'call_command' } })
    })
    expect(res.status).toBe(500)
    const body = (await res.json()) as { error: string }
    expect(body.error).toMatch(/compute service is not configured/i)
  })

  it('returns 500 with structured error JSON when computeCallError is thrown', async () => {
    const callErr = new Error('approval denied') as Error & { computeCallError: unknown }
    callErr.computeCallError = {
      error_code: 'approval_denied',
      message: 'Approval denied.',
      retry_after_user_action: false
    }
    const fakeCompute = {
      callCommand: async () => {
        throw callErr
      }
    }
    server = new NotebookLocalRpcServer({ execute: async () => ({}) } as never, {
      transport: 'tcp',
      computeService: fakeCompute as never
    })
    const { endpoint, token } = await sessionConnection(server)
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        method: 'computeCall',
        params: { op: 'call_command', provider_id: 'ssh:x', cmd: 'ls', intent: 'test' }
      })
    })
    expect(res.status).toBe(500)
    const body = (await res.json()) as { error: string }
    const parsed = JSON.parse(body.error)
    expect(parsed.error_code).toBe('approval_denied')
  })

  it('returns 400 for unknown op', async () => {
    const fakeCompute = { callCommand: async () => ({}) }
    server = new NotebookLocalRpcServer({ execute: async () => ({}) } as never, {
      transport: 'tcp',
      computeService: fakeCompute as never
    })
    const { endpoint, token } = await sessionConnection(server)
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ method: 'computeCall', params: { op: 'unknown_op' } })
    })
    expect(res.status).toBe(400)
    const body = (await res.json()) as { error: string }
    expect(body.error).toMatch(/unknown computecall op/i)
  })

  it('routes computeCall op=download to compute service download (session-cache)', async () => {
    const fakeLocalFile = {
      path: '/tmp/cs-session-abc/results.csv',
      name: 'results.csv',
      size: 1024,
      mimeType: 'text/csv'
    }
    const fakeCompute = {
      callCommand: async () => ({}),
      download: async (
        context: { sessionId: string; projectId: string },
        providerId: string,
        remotePath: string,
        dest: { kind: string }
      ) => ({
        ...fakeLocalFile,
        _args: { providerId, remotePath, destKind: dest.kind, context }
      })
    }
    server = new NotebookLocalRpcServer({ execute: async () => ({}) } as never, {
      transport: 'tcp',
      computeService: fakeCompute as never
    })
    const { endpoint, token } = await sessionConnection(server)
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        method: 'computeCall',
        params: {
          op: 'download',
          provider_id: 'ssh:biowulf',
          remote_path: '/remote/results.csv',
          session_id: 'forged-session',
          project_id: 'forged-project'
        }
      })
    })
    expect(res.status).toBe(200)
    const body = (await res.json()) as {
      result: typeof fakeLocalFile & { _args: Record<string, unknown> }
    }
    expect(body.result.name).toBe('results.csv')
    expect(body.result._args.providerId).toBe('ssh:biowulf')
    expect(body.result._args.remotePath).toBe('/remote/results.csv')
    expect(body.result._args.destKind).toBe('session-cache')
    expect(body.result._args.context).toEqual({
      sessionId: 's-42',
      projectId: 'project-1'
    })
  })

  it('returns 500 with download_denied error when download is denied', async () => {
    const err = new Error('Download denied') as Error & { code: string }
    err.code = 'download_denied'
    const fakeCompute = {
      callCommand: async () => ({}),
      download: async () => {
        throw err
      }
    }
    server = new NotebookLocalRpcServer({ execute: async () => ({}) } as never, {
      transport: 'tcp',
      computeService: fakeCompute as never
    })
    const { endpoint, token } = await sessionConnection(server)
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        method: 'computeCall',
        params: { op: 'download', provider_id: 'ssh:biowulf', remote_path: '/remote/secret.key' }
      })
    })
    expect(res.status).toBe(500)
    const body = (await res.json()) as { error: string }
    expect(body.error).toMatch(/download.denied|denied/i)
  })

  it('routes computeCall op=list to the compute service', async () => {
    const fakeHosts = [
      { providerId: 'ssh:biowulf', displayName: 'biowulf', shape: 'direct_ssh', probeResult: null }
    ]
    const fakeCompute = {
      callCommand: async () => ({}),
      list: async () => fakeHosts,
      getDetails: async () => ({ doc: '' }),
      appendDetails: async () => {},
      replaceDetails: async () => {}
    }
    server = new NotebookLocalRpcServer({ execute: async () => ({}) } as never, {
      transport: 'tcp',
      computeService: fakeCompute as never
    })
    const { endpoint, token } = await sessionConnection(server)
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ method: 'computeCall', params: { op: 'list' } })
    })
    expect(res.status).toBe(200)
    const body = (await res.json()) as { result: typeof fakeHosts }
    expect(body.result).toEqual(fakeHosts)
  })

  it('separates enabled catalog and Session-selected host discovery', async () => {
    const fakeHosts = [
      {
        providerId: 'ssh:cpu',
        displayName: 'CPU cluster',
        shape: 'scheduler_cluster',
        probeResult: undefined,
        detailsDoc: 'private cluster notes'
      },
      {
        providerId: 'ssh:gpu',
        displayName: 'GPU cluster',
        shape: 'direct_ssh',
        probeResult: {
          ok: true,
          probedAt: '2026-08-20T00:00:00.000Z',
          exitCode: 0,
          errorTail: null,
          gpus: [{ type: 'H100', count: 8 }]
        },
        detailsDoc: 'another private document'
      },
      {
        providerId: 'ssh:offline',
        displayName: 'Offline cluster',
        shape: 'direct_ssh',
        probeResult: {
          ok: false,
          probedAt: '2026-08-20T00:00:00.000Z',
          exitCode: 255,
          errorTail: 'unreachable'
        },
        detailsDoc: 'failure notes'
      }
    ]
    const enabledCatalog = [
      {
        provider_id: 'ssh:cpu',
        display_name: 'CPU cluster',
        shape: 'scheduler_cluster',
        status: 'not_probed',
        role: 'available'
      },
      {
        provider_id: 'ssh:gpu',
        display_name: 'GPU cluster',
        shape: 'direct_ssh',
        status: 'last_probe_ok',
        role: 'selected'
      }
    ]
    const fakeCompute = {
      callCommand: async () => ({}),
      list: async () => fakeHosts,
      listHosts: async () => enabledCatalog,
      listRegistered: async () => enabledCatalog,
      listPreferred: async () => enabledCatalog.filter((host) => host.role === 'selected'),
      getDetails: async () => ({ doc: '' }),
      appendDetails: async () => {},
      replaceDetails: async () => {}
    }
    server = new NotebookLocalRpcServer({ execute: async () => ({}) } as never, {
      transport: 'tcp',
      computeService: fakeCompute as never
    })
    const { endpoint, token } = await sessionConnection(server)
    const call = async (op: string): Promise<unknown> => {
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ method: 'computeCall', params: { op } })
      })
      expect(response.status).toBe(200)
      return ((await response.json()) as { result: unknown }).result
    }

    await expect(call('list_hosts')).resolves.toEqual(enabledCatalog)
    await expect(call('list_registered')).resolves.toEqual(enabledCatalog)
    await expect(call('list_preferred')).resolves.toEqual([
      {
        provider_id: 'ssh:gpu',
        display_name: 'GPU cluster',
        shape: 'direct_ssh',
        status: 'last_probe_ok',
        role: 'selected'
      }
    ])
    await expect(call('list')).resolves.toEqual(fakeHosts)
  })

  it('returns empty canonical discovery results when no hosts are enabled or selected', async () => {
    const fakeCompute = {
      callCommand: async () => ({}),
      list: async () => [],
      listHosts: async () => [],
      listRegistered: async () => [],
      listPreferred: async () => [],
      getDetails: async () => ({ doc: '' }),
      appendDetails: async () => {},
      replaceDetails: async () => {}
    }
    server = new NotebookLocalRpcServer({ execute: async () => ({}) } as never, {
      transport: 'tcp',
      computeService: fakeCompute as never
    })
    const { endpoint, token } = await sessionConnection(server)
    const call = async (op: string): Promise<unknown> => {
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ method: 'computeCall', params: { op } })
      })
      expect(response.status).toBe(200)
      return ((await response.json()) as { result: unknown }).result
    }

    await expect(call('list_registered')).resolves.toEqual([])
    await expect(call('list_preferred')).resolves.toEqual([])
  })

  it('returns an explicit empty probe snapshot when host details have never been probed', async () => {
    const fakeCompute = {
      callCommand: async () => ({}),
      list: async () => [],
      getDetails: async (_sessionId: string, providerId: string) => ({
        doc: `doc for ${providerId}`
      }),
      appendDetails: async () => {},
      replaceDetails: async () => {}
    }
    server = new NotebookLocalRpcServer({ execute: async () => ({}) } as never, {
      transport: 'tcp',
      computeService: fakeCompute as never
    })
    const { endpoint, token } = await sessionConnection(server)
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        method: 'computeCall',
        params: { op: 'details', provider_id: 'ssh:biowulf', mode: 'read' }
      })
    })
    expect(res.status).toBe(200)
    const body = (await res.json()) as {
      result: { doc: string; probe: unknown }
    }
    expect(body.result).toEqual({
      doc: 'doc for ssh:biowulf',
      probe: null
    })
  })

  it('projects successful probe resources only through details mode=read', async () => {
    const fakeCompute = {
      callCommand: async () => ({}),
      list: async () => [],
      getDetails: async () => ({
        doc: 'Use the gpu queue.',
        probeResult: {
          ok: true,
          probedAt: '2026-08-20T00:00:00.000Z',
          exitCode: 0,
          errorTail: null,
          cpus: 64,
          memMib: 524288,
          gpus: [{ type: 'H100', count: 8 }],
          detectedScheduler: 'slurm'
        }
      }),
      appendDetails: async () => {},
      replaceDetails: async () => {}
    }
    server = new NotebookLocalRpcServer({ execute: async () => ({}) } as never, {
      transport: 'tcp',
      computeService: fakeCompute as never
    })
    const { endpoint, token } = await sessionConnection(server)
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        method: 'computeCall',
        params: { op: 'details', provider_id: 'ssh:gpu', mode: 'read' }
      })
    })

    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual({
      result: {
        doc: 'Use the gpu queue.',
        probe: {
          ok: true,
          probed_at: '2026-08-20T00:00:00.000Z',
          exit_code: 0,
          error_tail: null,
          cpus: 64,
          mem_mib: 524288,
          gpus: [{ type: 'H100', count: 8 }],
          detected_scheduler: 'slurm'
        }
      }
    })
  })

  it('round-trips agent instructions independently from changing probe observations', async () => {
    const host: ComputeHost = {
      id: 'host-1',
      providerId: 'ssh:gpu',
      displayName: 'GPU cluster',
      shape: 'scheduler_cluster',
      executionMode: 'direct_ssh',
      sshAlias: 'gpu',
      sshOverrides: undefined,
      scratchRoot: undefined,
      scratchPinned: false,
      concurrencyLimit: undefined,
      probeResult: {
        ok: true,
        probedAt: '2026-09-08T00:00:00.000Z',
        exitCode: 0,
        errorTail: null,
        cpus: 128,
        detectedScheduler: 'slurm'
      },
      detailsDoc: '',
      detailsUpdatedAt: undefined,
      detailsUpdatedBy: undefined,
      createdAt: 1,
      updatedAt: 1
    }
    const repository = {
      get: async (providerId: string) => (providerId === host.providerId ? host : null),
      list: async () => [host],
      updateDetails: async (
        providerId: string,
        text: string,
        author: 'user' | 'agent',
        hostId: string,
        oldText: string
      ) => {
        if (providerId !== host.providerId || hostId !== host.id || oldText !== host.detailsDoc) {
          return false
        }
        host.detailsDoc = text
        host.detailsUpdatedBy = author
        return true
      }
    } as unknown as ComputeHostRepository
    const compute = new ComputeService({ runner: {} as never, repository })
    const agentCompute = new AgentComputeService(compute, {
      getEnabled: () => [host.providerId],
      getSelected: () => [host.providerId]
    })
    server = new NotebookLocalRpcServer({ execute: async () => ({}) } as never, {
      transport: 'tcp',
      computeService: agentCompute
    })
    const { endpoint, token } = await sessionConnection(server)
    const details = async (
      params: Record<string, unknown>
    ): Promise<{ response: Response; body: Record<string, unknown> }> => {
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          method: 'computeCall',
          params: { op: 'details', provider_id: host.providerId, ...params }
        })
      })
      return { response, body: (await response.json()) as Record<string, unknown> }
    }

    const initial = await details({ mode: 'read' })
    expect(initial.body).toEqual({
      result: {
        doc: '',
        probe: {
          ok: true,
          probed_at: '2026-09-08T00:00:00.000Z',
          exit_code: 0,
          error_tail: null,
          cpus: 128,
          detected_scheduler: 'slurm'
        }
      }
    })
    const initialDoc = (initial.body.result as { doc: string }).doc

    const policy = 'Always use direct SSH. Do not submit Slurm jobs without explicit user approval.'
    const replaced = await details({ mode: 'replace', text: policy, old_text: initialDoc })
    expect(replaced.response.status).toBe(200)
    expect(replaced.body).toEqual({ result: { ok: true } })
    expect((await details({ mode: 'read' })).body).toMatchObject({ result: { doc: policy } })

    const note = 'Default to the standard partition.'
    const appendedWrite = await details({ mode: 'append', text: note })
    expect(appendedWrite.response.status).toBe(200)
    expect(appendedWrite.body).toEqual({ result: { ok: true } })
    const appended = await details({ mode: 'read' })
    expect(appended.body).toMatchObject({ result: { doc: `${policy}\n${note}` } })
    const appendedDoc = (appended.body.result as { doc: string }).doc

    host.probeResult = {
      ...host.probeResult!,
      probedAt: '2026-09-08T01:00:00.000Z',
      cpus: 256
    }
    const reprobed = await details({ mode: 'read' })
    expect(reprobed.body).toMatchObject({
      result: {
        doc: `${policy}\n${note}`,
        probe: { probed_at: '2026-09-08T01:00:00.000Z', cpus: 256 }
      }
    })

    const revisedPolicy = `${appendedDoc}\nA detected scheduler is only an observation.`
    expect(
      (
        await details({
          mode: 'replace',
          text: revisedPolicy,
          old_text: appendedDoc
        })
      ).response.status
    ).toBe(200)
    expect((await details({ mode: 'read' })).body).toMatchObject({
      result: { doc: revisedPolicy, probe: { detected_scheduler: 'slurm' } }
    })

    const stale = await details({
      mode: 'replace',
      text: 'stale overwrite',
      old_text: appendedDoc
    })
    expect(stale.response.status).toBe(500)
    expect(stale.body.error).toMatch(/old_text|details_conflict/i)
    expect((await details({ mode: 'read' })).body).toMatchObject({
      result: { doc: revisedPolicy }
    })
  })

  it('routes computeCall op=details mode=append to appendDetails with author=agent', async () => {
    let capturedArgs: unknown
    const fakeCompute = {
      callCommand: async () => ({}),
      list: async () => [],
      getDetails: async () => ({ doc: '' }),
      appendDetails: async (_sessionId: string, providerId: string, args: unknown) => {
        capturedArgs = { providerId, ...((args ?? {}) as object) }
      },
      replaceDetails: async () => {}
    }
    server = new NotebookLocalRpcServer({ execute: async () => ({}) } as never, {
      transport: 'tcp',
      computeService: fakeCompute as never
    })
    const { endpoint, token } = await sessionConnection(server)
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        method: 'computeCall',
        params: { op: 'details', provider_id: 'ssh:biowulf', mode: 'append', text: '## Note\nhi' }
      })
    })
    expect(res.status).toBe(200)
    expect(capturedArgs).toMatchObject({
      providerId: 'ssh:biowulf',
      text: '## Note\nhi',
      author: 'agent'
    })
  })

  it('routes computeCall op=details mode=replace to replaceDetails with author=agent', async () => {
    let capturedArgs: unknown
    const fakeCompute = {
      callCommand: async () => ({}),
      list: async () => [],
      getDetails: async () => ({ doc: '' }),
      appendDetails: async () => {},
      replaceDetails: async (_sessionId: string, providerId: string, args: unknown) => {
        capturedArgs = { providerId, ...((args ?? {}) as object) }
      }
    }
    server = new NotebookLocalRpcServer({ execute: async () => ({}) } as never, {
      transport: 'tcp',
      computeService: fakeCompute as never
    })
    const { endpoint, token } = await sessionConnection(server)
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        method: 'computeCall',
        params: {
          op: 'details',
          provider_id: 'ssh:biowulf',
          mode: 'replace',
          text: 'new doc',
          old_text: 'old doc'
        }
      })
    })
    expect(res.status).toBe(200)
    expect(capturedArgs).toMatchObject({
      providerId: 'ssh:biowulf',
      text: 'new doc',
      oldText: 'old doc',
      author: 'agent'
    })
  })

  it('returns 400 for unknown details mode', async () => {
    const fakeCompute = {
      callCommand: async () => ({}),
      list: async () => [],
      getDetails: async () => ({ doc: '' }),
      appendDetails: async () => {},
      replaceDetails: async () => {}
    }
    server = new NotebookLocalRpcServer({ execute: async () => ({}) } as never, {
      transport: 'tcp',
      computeService: fakeCompute as never
    })
    const { endpoint, token } = await sessionConnection(server)
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        method: 'computeCall',
        params: { op: 'details', provider_id: 'ssh:biowulf', mode: 'zap' }
      })
    })
    expect(res.status).toBe(400)
    const body = (await res.json()) as { error: string }
    expect(body.error).toMatch(/unknown details mode/i)
  })

  it('routes submit_job for an Available Compute Host with canonical arguments', async () => {
    const captured: unknown[] = []
    const fakeJob = { job_id: 'job-42', status: 'queued' }
    const fakeCompute = {
      submitJob: async (...args: unknown[]) => {
        captured.push(...args)
        return fakeJob
      },
      listCompute: () => ['ssh:preferred-elsewhere']
    }
    server = new NotebookLocalRpcServer({ execute: async () => ({}) } as never, {
      transport: 'tcp',
      computeService: fakeCompute as never
    })
    const { endpoint, token } = await sessionConnection(server)
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        method: 'computeCall',
        params: {
          op: 'submit_job',
          provider_id: 'ssh:biowulf',
          intent: 'analyze data',
          command: 'python analyze.py',
          environment: 'module load python',
          resources: { cpus: 4, memory_gb: 16 },
          inputs: ['data/input.csv'],
          outputs: [{ path: 'results.csv', featured: true }],
          harvest: { mode: 'manifest' },
          timeout_seconds: 600,
          workspace_cwd: 'workspace/project',
          session_id: 'forged-session',
          project_id: 'forged-project'
        }
      })
    })

    expect(res.status).toBe(200)
    await expect(res.json()).resolves.toEqual({ result: fakeJob })
    expect(captured).toEqual([
      { sessionId: 's-42', projectId: 'project-1' },
      'ssh:biowulf',
      'analyze data',
      'python analyze.py',
      {
        environment: 'module load python',
        resourceRequest: JSON.stringify({ cpus: 4, memory_gb: 16 }),
        inputs: ['data/input.csv'],
        outputManifest: JSON.stringify([{ path: 'results.csv', featured: true }]),
        harvestConfig: JSON.stringify({ mode: 'manifest' }),
        timeoutSeconds: 600,
        workspaceCwd: 'workspace/project'
      },
      expect.any(AbortSignal)
    ])
  })

  it('binds Compute lineage to the active trusted control Run', async () => {
    const submitJob = vi.fn(async () => ({ job_id: 'job-trusted', status: 'queued' }))
    server = new NotebookLocalRpcServer({ execute: async () => ({}) } as never, {
      transport: 'tcp',
      computeService: { submitJob } as never
    })
    const connection = await server.issueControlConnection(
      'trusted-session',
      'trusted-project',
      'root-frame-trusted-session'
    )
    const endInvocation = connection.beginControlInvocation({
      turnId: 'turn-1',
      controlInvocationGeneration: 1,
      toolInvocationId: 'run-trusted'
    })
    try {
      const response = await fetch(connection.endpoint, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${connection.token}`,
          'content-type': 'application/json',
          'x-open-science-control-invocation': endInvocation.nonce
        },
        body: JSON.stringify({
          method: 'computeCall',
          params: {
            op: 'submit_job',
            provider_id: 'ssh:cluster',
            intent: 'analyze',
            command: 'python analyze.py',
            sessionId: 'forged-session',
            projectId: 'forged-project',
            producerRunId: 'forged-run'
          }
        })
      })

      expect(response.status).toBe(200)
      expect(submitJob).toHaveBeenCalledWith(
        {
          sessionId: 'trusted-session',
          projectId: 'trusted-project',
          producerRunId: 'run-trusted'
        },
        'ssh:cluster',
        'analyze',
        'python analyze.py',
        expect.any(Object),
        expect.any(AbortSignal)
      )
    } finally {
      endInvocation()
      connection.release()
    }
  })

  it('reuses the first submit_job result when the same invocation is retried', async () => {
    const submitJob = vi
      .fn()
      .mockResolvedValueOnce({ job_id: 'job-1', status: 'queued' })
      .mockResolvedValueOnce({ job_id: 'job-2', status: 'queued' })
    server = new NotebookLocalRpcServer({ execute: async () => ({}) } as never, {
      transport: 'tcp',
      computeService: { submitJob } as never
    })
    const { endpoint, token } = await sessionConnection(server)
    const submit = (): Promise<Response> =>
      fetch(endpoint, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          method: 'computeCall',
          params: {
            op: 'submit_job',
            invocation_id: 'invocation-1',
            provider_id: 'ssh:biowulf',
            intent: 'analyze data',
            command: 'python analyze.py'
          }
        })
      })

    await expect((await submit()).json()).resolves.toEqual({
      result: { job_id: 'job-1', status: 'queued' }
    })
    await expect((await submit()).json()).resolves.toEqual({
      result: { job_id: 'job-1', status: 'queued' }
    })
    expect(submitJob).toHaveBeenCalledTimes(1)
  })

  it('rejects a reused submit_job invocation with a different request', async () => {
    const submitJob = vi.fn().mockResolvedValue({ job_id: 'job-1', status: 'queued' })
    server = new NotebookLocalRpcServer({ execute: async () => ({}) } as never, {
      transport: 'tcp',
      computeService: { submitJob } as never
    })
    const { endpoint, token } = await sessionConnection(server)
    const submit = (command: string): Promise<Response> =>
      fetch(endpoint, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          method: 'computeCall',
          params: {
            op: 'submit_job',
            invocation_id: 'invocation-1',
            provider_id: 'ssh:biowulf',
            intent: 'analyze data',
            command
          }
        })
      })

    expect((await submit('python analyze.py')).status).toBe(200)
    const conflict = await submit('python different.py')

    expect(conflict.status).toBe(409)
    await expect(conflict.json()).resolves.toEqual({
      error: expect.stringContaining(
        'Compute submission identity conflicts with a different request.'
      )
    })
    expect(submitJob).toHaveBeenCalledTimes(1)
  })

  it('bounds completed submit_job invocations for a long-lived session', async () => {
    const submitJob = vi.fn().mockImplementation(async () => ({
      job_id: `job-${submitJob.mock.calls.length}`,
      status: 'queued'
    }))
    server = new NotebookLocalRpcServer({ execute: async () => ({}) } as never, {
      transport: 'tcp',
      computeService: { submitJob } as never
    })
    const { endpoint, token } = await sessionConnection(server)
    const submit = async (invocationId: string): Promise<{ job_id: string; status: string }> => {
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          method: 'computeCall',
          params: {
            op: 'submit_job',
            invocation_id: invocationId,
            provider_id: 'ssh:biowulf',
            intent: 'analyze data',
            command: 'python analyze.py'
          }
        })
      })
      const body = (await response.json()) as { result: { job_id: string; status: string } }
      return body.result
    }

    for (let index = 0; index <= 100; index += 1) {
      await submit(`invocation-${index}`)
    }

    await expect(submit('invocation-0')).resolves.toEqual({
      job_id: 'job-102',
      status: 'queued'
    })
    await expect(submit('invocation-100')).resolves.toEqual({
      job_id: 'job-101',
      status: 'queued'
    })
    expect(submitJob).toHaveBeenCalledTimes(102)
  })

  it('retains in-flight submit_job invocations while bounding completed entries', async () => {
    let resolvePending!: (value: { job_id: string; status: string }) => void
    const pending = new Promise<{ job_id: string; status: string }>((resolve) => {
      resolvePending = resolve
    })
    const submitJob = vi.fn().mockImplementation(async () => {
      if (submitJob.mock.calls.length === 1) return pending
      return { job_id: `job-${submitJob.mock.calls.length}`, status: 'queued' }
    })
    server = new NotebookLocalRpcServer({ execute: async () => ({}) } as never, {
      transport: 'tcp',
      computeService: { submitJob } as never
    })
    const { endpoint, token } = await sessionConnection(server)
    const submit = async (invocationId: string): Promise<{ job_id: string; status: string }> => {
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          method: 'computeCall',
          params: {
            op: 'submit_job',
            invocation_id: invocationId,
            provider_id: 'ssh:biowulf',
            intent: 'analyze data',
            command: 'python analyze.py'
          }
        })
      })
      const body = (await response.json()) as { result: { job_id: string; status: string } }
      return body.result
    }

    const firstPending = submit('pending-invocation')
    await vi.waitFor(() => expect(submitJob).toHaveBeenCalledTimes(1))
    const retriedPending = submit('pending-invocation')
    for (let index = 0; index <= 100; index += 1) {
      await submit(`completed-invocation-${index}`)
    }

    resolvePending({ job_id: 'job-pending', status: 'queued' })
    await expect(firstPending).resolves.toEqual({ job_id: 'job-pending', status: 'queued' })
    await expect(retriedPending).resolves.toEqual({ job_id: 'job-pending', status: 'queued' })
    expect(submitJob).toHaveBeenCalledTimes(102)
  })

  it('keeps a successor session cache when an old submit_job later fails', async () => {
    let rejectOldSubmission!: (error: Error) => void
    const oldSubmission = new Promise<never>((_resolve, reject) => {
      rejectOldSubmission = reject
    })
    const submitJob = vi.fn().mockImplementation(async () => {
      if (submitJob.mock.calls.length === 1) return oldSubmission
      return { job_id: `job-${submitJob.mock.calls.length}`, status: 'queued' }
    })
    server = new NotebookLocalRpcServer({ execute: async () => ({}) } as never, {
      transport: 'tcp',
      computeService: { submitJob } as never
    })
    const submit = (endpoint: string, token: string, invocationId: string): Promise<Response> =>
      fetch(endpoint, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          method: 'computeCall',
          params: {
            op: 'submit_job',
            invocation_id: invocationId,
            provider_id: 'ssh:biowulf',
            intent: 'analyze data',
            command: 'python analyze.py'
          }
        })
      })

    const oldConnection = await sessionConnection(server)
    const oldResponse = submit(oldConnection.endpoint, oldConnection.token, 'old-invocation')
    await vi.waitFor(() => expect(submitJob).toHaveBeenCalledTimes(1))
    server.releaseSessionCapabilities('s-42')

    const successorConnection = await sessionConnection(server)
    await expect(
      (
        await submit(successorConnection.endpoint, successorConnection.token, 'new-invocation')
      ).json()
    ).resolves.toEqual({ result: { job_id: 'job-2', status: 'queued' } })

    rejectOldSubmission(new Error('old submission failed'))
    expect((await oldResponse).status).toBe(500)
    await expect(
      (
        await submit(successorConnection.endpoint, successorConnection.token, 'new-invocation')
      ).json()
    ).resolves.toEqual({ result: { job_id: 'job-2', status: 'queued' } })
    expect(submitJob).toHaveBeenCalledTimes(2)
  })

  it('serializes submit_job compute call errors', async () => {
    const submitErr = new Error('approval denied') as Error & { computeCallError: unknown }
    submitErr.computeCallError = {
      error_code: 'approval_denied',
      message: 'Approval denied.',
      retry_after_user_action: false
    }
    const fakeCompute = {
      submitJob: async () => {
        throw submitErr
      }
    }
    server = new NotebookLocalRpcServer({ execute: async () => ({}) } as never, {
      transport: 'tcp',
      computeService: fakeCompute as never
    })
    const { endpoint, token } = await sessionConnection(server)
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        method: 'computeCall',
        params: {
          op: 'submit_job',
          provider_id: 'ssh:biowulf',
          intent: 'analyze data',
          command: 'python analyze.py'
        }
      })
    })

    expect(res.status).toBe(500)
    const body = (await res.json()) as { error: string }
    expect(JSON.parse(body.error)).toEqual(submitErr.computeCallError)
  })

  it('routes computeCall op=job_status to the compute service', async () => {
    const fakeStatus = { job_id: 'job-42', status: 'running' }
    const seenCalls: unknown[][] = []
    const fakeCompute = {
      getJobStatus: async (...args: unknown[]) => {
        seenCalls.push(args)
        return fakeStatus
      }
    }
    server = new NotebookLocalRpcServer({ execute: async () => ({}) } as never, {
      transport: 'tcp',
      computeService: fakeCompute as never
    })
    const { endpoint, token } = await sessionConnection(server)
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        method: 'computeCall',
        params: { op: 'job_status', provider_id: 'ssh:biowulf', job_id: 'job-42' }
      })
    })

    expect(res.status).toBe(200)
    await expect(res.json()).resolves.toEqual({ result: fakeStatus })
    expect(seenCalls).toEqual([
      [{ sessionId: 's-42', projectId: 'project-1' }, 'ssh:biowulf', 'job-42']
    ])
  })

  it('routes computeCall op=job_cancel with trusted Session and Project ownership', async () => {
    const result = { job_id: 'job-42', status: 'running', cancellation_status: 'cancelling' }
    const cancelJob = vi.fn(async () => result)
    server = new NotebookLocalRpcServer({ execute: async () => ({}) } as never, {
      transport: 'tcp',
      computeService: { cancelJob } as never
    })
    const { endpoint, token } = await sessionConnection(server)
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        method: 'computeCall',
        params: { op: 'job_cancel', provider_id: 'ssh:biowulf', job_id: 'job-42' }
      })
    })

    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual({ result })
    expect(cancelJob).toHaveBeenCalledWith(
      { sessionId: 's-42', projectId: 'project-1' },
      'ssh:biowulf',
      'job-42'
    )
  })

  it('routes computeCall op=job_result to getJobResult', async () => {
    const fakeResult = {
      job_id: 'job-42',
      producer_run_id: 'notebook-run-42',
      status: 'success',
      exit_code: 0,
      local_output_root: '/storage/notebooks/project-1/s-42',
      featured_files: ['hpc/job-42/featured/out.result'],
      hidden_files: [],
      output_files: ['hpc/job-42/featured/out.result'],
      left_on_remote: [],
      remote_workdir: '~/.openscience/jobs/job-42',
      stdout_tail: 'done\n',
      stderr_tail: ''
    }
    const fakeCompute = {
      callCommand: async () => ({}),
      list: async () => [],
      getDetails: async () => ({ doc: '' }),
      appendDetails: async () => {},
      replaceDetails: async () => {},
      submitJob: async () => ({}),
      getJobStatus: async () => ({}),
      getJobResult: async (
        _context: { sessionId: string; projectId: string },
        _providerId: string,
        jobId: string
      ) => ({ ...fakeResult, job_id: jobId }),
      listCompute: () => []
    }
    server = new NotebookLocalRpcServer({ execute: async () => ({}) } as never, {
      transport: 'tcp',
      computeService: fakeCompute as never
    })
    const { endpoint, token } = await sessionConnection(server)
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        method: 'computeCall',
        params: { op: 'job_result', provider_id: 'ssh:biowulf', job_id: 'job-42' }
      })
    })
    expect(res.status).toBe(200)
    const body = (await res.json()) as { result: typeof fakeResult }
    expect(body.result.job_id).toBe('job-42')
    expect(body.result.producer_run_id).toBe('notebook-run-42')
    expect(body.result.local_output_root).toBe('/storage/notebooks/project-1/s-42')
    expect(body.result.featured_files).toContain('hpc/job-42/featured/out.result')
    expect(body.result.output_files).toContain('hpc/job-42/featured/out.result')
  })

  it('routes computeCall op=job_result errors through computeError serialization', async () => {
    const fakeCompute = {
      callCommand: async () => ({}),
      list: async () => [],
      getDetails: async () => ({ doc: '' }),
      appendDetails: async () => {},
      replaceDetails: async () => {},
      submitJob: async () => ({}),
      getJobStatus: async () => ({}),
      getJobResult: async () => {
        throw new Error('No compute job found with id "missing".')
      },
      listCompute: () => []
    }
    server = new NotebookLocalRpcServer({ execute: async () => ({}) } as never, {
      transport: 'tcp',
      computeService: fakeCompute as never
    })
    const { endpoint, token } = await sessionConnection(server)
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        method: 'computeCall',
        params: { op: 'job_result', provider_id: 'ssh:biowulf', job_id: 'missing' }
      })
    })
    expect(res.status).toBe(500)
    const body = (await res.json()) as { error: string }
    expect(body.error).toMatch(/No compute job/)
  })
})
