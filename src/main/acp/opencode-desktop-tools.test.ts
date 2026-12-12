/* eslint-disable @typescript-eslint/explicit-function-return-type */
import { createHash } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { expect, it, vi } from 'vitest'
import { createOpencodeFramework } from '../agent-framework/opencode'
import {
  desktopTicketField,
  OpenCodeCatalogMismatch
} from '../agent-framework/opencode-desktop-plugin'
import {
  notebookRouteEndpointEnv,
  notebookRouteTokenEnv
} from '../agent-framework/opencode-notebook-plugin'
import { AgentMcpHttpHost } from './mcp-http-host'
import { AcpOpenCodeNotebook, type OpenCodeNotebookScope } from './opencode-session-tools'
import { OpenCodeDesktopTools } from './opencode-desktop-tools'
import { modelFacingAppMcpToolName } from '../agent-framework/app-mcp-names'
import { notebookRpcToolsForEnvironment } from '../notebook/mcp-server'

it('checks each shared Session mount against the plugin catalog without native MCP registration', async () => {
  const host = new AgentMcpHttpHost()
  const { endpoint, token } = await host.ensureStarted()
  const catalog = notebookRpcToolsForEnvironment({ memoryTools: true, wslSetupTools: true }).map(
    ({ name }) => modelFacingAppMcpToolName('opencode', 'open-science-notebook', name)
  )
  const requests: string[] = []
  const api = createServer((req, res) => {
    requests.push(req.method + ' ' + req.url)
    res
      .writeHead(200, { 'content-type': 'application/json' })
      .end(
        JSON.stringify(
          req.method === 'GET' ? catalog : { 'open-science-notebook': { status: 'connected' } }
        )
      )
  })
  await new Promise<void>((ok) => api.listen(0, '127.0.0.1', ok))
  try {
    const usage = {
      baseUrl: 'http://127.0.0.1:' + (api.address() as AddressInfo).port,
      authorization: 'Basic fixture'
    }
    const managedTools = new OpenCodeDesktopTools(
      endpoint + '/opencode/desktop',
      'Bearer ' + token,
      usage
    )
    const scopes = new Map<string, OpenCodeNotebookScope>()
    const connection = {} as OpenCodeNotebookScope['connection']
    for (const id of ['A', 'B', 'dedicated']) {
      host.registerNotebook(id, {
        endpoint,
        token,
        projectId: 'project',
        sessionId: id,
        workspaceCwd: '/same',
        wslSetupTools: id === 'B'
      })
      scopes.set(id, {
        api: usage,
        connection,
        revision: 1,
        session: {} as OpenCodeNotebookScope['session'],
        servers: [
          {
            name: 'open-science-notebook',
            type: 'http',
            url: host.urlFor('notebook', id),
            headers: [{ name: 'authorization', value: 'Bearer ' + token }]
          }
        ],
        managedTools: id === 'dedicated' ? undefined : managedTools
      })
    }
    const verifier = new AcpOpenCodeNotebook((id) => scopes.get(id))
    const verify = (id: string, mountFrom = id) =>
      verifier.verify({
        providerSessionId: id,
        cwd: '/same',
        providerRefreshed: false,
        mcpServers: scopes.get(mountFrom)!.servers
      })
    await Promise.all([verify('A'), verify('B')])
    await expect(verify('A', 'B')).rejects.toThrow()
    catalog.splice(catalog.indexOf('open_science_notebook_wsl_setup_diagnostics'), 1)
    await expect(verify('B')).rejects.toThrow()
    await verify('A')
    const old = scopes.get('A')!.servers[0]
    host.registerNotebook('A', {
      endpoint,
      token,
      projectId: 'project',
      sessionId: 'A',
      workspaceCwd: '/same'
    })
    await verifier.verify({
      providerSessionId: 'A',
      cwd: '/same',
      providerRefreshed: false,
      mcpServers: [
        {
          ...old,
          type: 'http',
          url: host.urlFor('notebook', 'A'),
          headers: [{ name: 'authorization', value: 'Bearer ' + token }]
        }
      ]
    })
    await expect(verify('A')).rejects.toThrow()
    expect(requests).toEqual(Array(6).fill('GET /experimental/tool/ids?directory=%2Fsame'))
    await verify('dedicated')
    expect(requests.at(-1)).toBe('POST /mcp?directory=%2Fsame')
  } finally {
    await host.close()
    api.closeAllConnections()
    await new Promise<void>((ok) => api.close(() => ok()))
  }
})

it('registers one shared catalog per directory and forwards admitted calls to their own Session', async () => {
  const host = new AgentMcpHttpHost()
  const pluginRoot = await mkdtemp(join(tmpdir(), 'open-science-desktop-tools-'))
  const registrations: string[] = []
  const api = createServer((req, res) => {
    registrations.push(req.url!)
    res
      .writeHead(200, { 'content-type': 'application/json' })
      .end(JSON.stringify({ open_science_web: { status: 'connected' } }))
  })
  await new Promise<void>((ok) => api.listen(0, '127.0.0.1', ok))
  const client = new Client({ name: 'fixture', version: '1' })
  try {
    const enabled = await host.enableDesktopTools({
      framework: createOpencodeFramework(),
      executablePath: 'fixture',
      env: { OPENCODE_CONFIG_CONTENT: '{}' },
      opencodeDesktopPlugin: join(pluginRoot, 'desktop.mjs'),
      opencodeConfigFiles: [],
      opencodeUsageApi: {
        baseUrl: 'http://127.0.0.1:' + (api.address() as AddressInfo).port,
        authorization: 'Basic fixture'
      }
    })
    expect(host.openCodeNotebookRoute).toBeDefined()
    expect(enabled.env[notebookRouteEndpointEnv]).toContain('/opencode/notebook')
    expect(enabled.env[notebookRouteTokenEnv]).toBe(host.openCodeNotebookRoute?.connection.token)
    expect(enabled.opencodeConfigFiles).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ path: expect.stringMatching(/notebook\.mjs$/) })
      ])
    )
    const gateway = host.desktopTools!
    const { token } = await host.ensureStarted()
    const handlers = ['A', 'B'].map((label) =>
      vi.fn(async () => {
        throw new Error(label)
      })
    )
    const [a, b] = handlers.map((fetchPage, i) => {
      host.registerWeb('session-' + i, { fetchPage })
      return {
        type: 'http' as const,
        name: i === 0 ? 'open-science-web' : 'open_science_web',
        url: host.urlFor('web', 'session-' + i),
        headers: [{ name: 'Authorization', value: 'Bearer ' + token }]
      }
    })
    await Promise.all([gateway.admit('/same', [a]), gateway.admit('/same', [b])])
    expect(registrations).toHaveLength(1)
    await expect(
      gateway.admit('/same', [{ ...a, name: 'open_science_notebook' }])
    ).rejects.toBeInstanceOf(OpenCodeCatalogMismatch)
    await expect(gateway.admit('/same', [])).rejects.toBeInstanceOf(OpenCodeCatalogMismatch)
    await expect(
      gateway.admit('/same', [{ ...a, url: 'https://example.invalid/' }])
    ).rejects.toBeInstanceOf(OpenCodeCatalogMismatch)
    const abortA = new AbortController()
    gateway.bind('A', [a], abortA.signal)
    gateway.bind('B', [b], new AbortController().signal)
    const headers = { authorization: 'Bearer ' + gateway.token }
    await client.connect(
      new StreamableHTTPClientTransport(new URL(gateway.endpoint + '/open_science_web'), {
        requestInit: { headers }
      })
    )
    expect((await client.listTools()).tools.map((t) => t.name)).toEqual(['web_fetch'])
    const args = { url: 'https://example.org/' }
    const prepare = (sessionID: string, callID: string) =>
      fetch(gateway.endpoint + '/prepare', {
        method: 'POST',
        headers: { ...headers, 'content-type': 'application/json' },
        body: JSON.stringify({
          sessionID,
          callID,
          tool: 'open_science_web_web_fetch',
          digest: createHash('sha256').update(JSON.stringify(args)).digest('hex')
        })
      })
    const ticket = async (session: string, id: string) =>
      (await (await prepare(session, id)).json()).ticket as string
    const call = (value: string, url = args.url) =>
      client.callTool({ name: 'web_fetch', arguments: { url, [desktopTicketField]: value } })
    const first = await ticket('A', 'one')
    await call(first)
    expect(handlers[0]).toHaveBeenCalledOnce()
    expect(handlers[1]).not.toHaveBeenCalled()
    await expect(call(first)).rejects.toThrow()
    const stale = await ticket('A', 'two')
    abortA.abort()
    await expect(call(stale)).rejects.toThrow()
    expect((await prepare('A', 'after')).status).toBe(403)
    await expect(call(await ticket('B', 'swap'), 'https://example.net/')).rejects.toThrow()
    expect(handlers[1]).not.toHaveBeenCalled()
    await call(await ticket('B', 'one'))
    expect(handlers[1]).toHaveBeenCalledOnce()
  } finally {
    await client.close()
    await host.close()
    api.closeAllConnections()
    await new Promise<void>((ok) => api.close(() => ok()))
    await rm(pluginRoot, { recursive: true, force: true })
  }
})
