import { describe, expect, it, vi } from 'vitest'
import { resolve } from 'node:path'
import { once } from 'node:events'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { harnessFramework } from '../agent-framework/harness'
import { createSkillRuntimeAcpServerConfig } from '../skills/runtime-mcp-server'

import { SCHEDULE_MCP_NAME, scheduleToolInputs } from '../../shared/session-schedules'
import type { ScheduleMcp } from '../schedules/mcp'
import type { ShellRuntimeBinding } from '../../shared/notebook'
import { NotebookLocalRpcServer } from '../notebook/local-rpc-server'
import type { NotebookRpcConnection } from '../notebook/mcp-server'
import { NotebookExecutionIntent } from '../notebook/execution-intent'
import {
  claudeCodeFramework,
  codeBuddyFramework,
  codexFramework,
  opencodeFramework
} from '../agent-framework'
import { AgentMcpHttpHost } from './mcp-http-host'
import {
  AcpSessionCapabilityOwner,
  CURRENT_PRIMARY_SESSION_CAPABILITY_POLICY,
  REVIEWER_SESSION_CAPABILITY_POLICY,
  SIDE_CHAT_SESSION_CAPABILITY_POLICY,
  policyAllowsSessionCapability,
  type SessionCapabilityProvision
} from './session-capability-owner'

const imageEditPreset = 'openai/gpt-image-2.6'

const createOwner = (
  overrides: ConstructorParameters<typeof AcpSessionCapabilityOwner>[0] = {}
): AcpSessionCapabilityOwner =>
  new AcpSessionCapabilityOwner({
    artifacts: {
      dataRoot: '/data',
      projectId: 'project',
      mcpEntryPath: '/app/main.js'
    },
    notebook: {
      projectId: 'project',
      mcpEntryPath: '/app/main.js',
      getRpcConnection: async () => ({ endpoint: 'http://127.0.0.1:1', token: 'notebook' })
    },
    skillImport: {
      mcpEntryPath: '/app/main.js',
      getRpcConnection: async () => ({ endpoint: 'http://127.0.0.1:2', token: 'skill' })
    },
    ...overrides
  })

describe('ACP session capability owner', () => {
  it.each(['revoke', 'dispose'] as const)(
    'forgets the delegate Notebook connection on %s',
    async (action) => {
      const owner = createOwner()
      const request = {
        stableAppSessionId: 'session',
        sessionCwd: '/workspace',
        projectId: 'project',
        framework: claudeCodeFramework,
        nativeMcpEnabled: true,
        bridgeMcpAliasesEnabled: false,
        policy: CURRENT_PRIMARY_SESSION_CAPABILITY_POLICY
      }
      const delegate = {
        notebook: { endpoint: 'http://127.0.0.1:3', token: 'old-delegate-token' },
        permissionGrant: { projectId: 'project', sessionId: 'parent' }
      }
      const delegated = await owner.provision({ ...request, delegate })
      delegated.commit('session')
      if (action === 'revoke') owner.revokeSession('session')
      else owner.dispose()
      const next = await owner.provision(request)
      next.commit('session')
      const refresh = await owner.prepareNotebookConnectionRefresh({
        appSessionId: 'session',
        projectId: 'project',
        cwd: '/workspace',
        executionIntent: new NotebookExecutionIntent({ projectId: 'project', sessionId: 'session' })
      })
      expect(JSON.stringify(refresh.mcpServers)).not.toContain('old-delegate-token')
      refresh.release()
      owner.dispose()
    }
  )

  it('refreshes only Notebook credentials while preserving other capabilities and the namespace', async () => {
    let sequence = 0
    const notebook = {
      projectId: 'project',
      mcpEntryPath: '/app/main.js',
      getRpcConnection: vi.fn(async () => ({
        endpoint: 'http://127.0.0.1:1',
        token: `notebook-${++sequence}`
      }))
    }
    const owner = createOwner({ notebook })
    const provision = await owner.provision({
      stableAppSessionId: 'session',
      sessionCwd: '/workspace',
      projectId: 'project',
      framework: claudeCodeFramework,
      nativeMcpEnabled: true,
      bridgeMcpAliasesEnabled: false,
      policy: CURRENT_PRIMARY_SESSION_CAPABILITY_POLICY
    })
    provision.commit('session')
    const before = owner.mcpServersFor('session')
    const intent = new NotebookExecutionIntent({ projectId: 'project', sessionId: 'session' })
    const refresh = await owner.prepareNotebookConnectionRefresh({
      appSessionId: 'session',
      projectId: 'project',
      cwd: '/workspace',
      executionIntent: intent
    })
    const retained = before.filter(({ name }) => !name.includes('notebook'))
    expect(retained.length).toBeGreaterThan(0)
    for (const server of retained)
      expect(refresh.mcpServers.find(({ name }) => name === server.name)).toBe(server)
    expect(JSON.stringify(refresh.mcpServers)).toContain('notebook-2')
    expect(notebook.getRpcConnection).toHaveBeenLastCalledWith(
      expect.objectContaining({
        sessionId: 'session',
        executionIntent: intent
      })
    )
    refresh.commit()
    expect(owner.mcpServersFor('session')).toEqual(refresh.mcpServers)
    expect(owner.notebookExecutionIntentFor('session')).toBe(intent)
  })
  it.each([
    { outcome: 'discarded', memoryTools: false },
    { outcome: 'url failure', memoryTools: true },
    { outcome: 'activation failure', memoryTools: true }
  ])(
    'keeps the committed Notebook HTTP route after refresh is $outcome',
    async ({ outcome, memoryTools }) => {
      const host = new AgentMcpHttpHost()
      const releases = [vi.fn(), vi.fn()]
      const activate = vi.fn()
      let sequence = 0
      const owner = createOwner({
        artifacts: undefined,
        notebook: {
          memoryTools,
          projectId: 'project',
          mcpEntryPath: '/app/main.js',
          getRpcConnection: async () => ({
            release: releases[sequence],
            token: `notebook-${++sequence}`,
            endpoint: 'http://127.0.0.1:1',
            deferExecution: () => activate
          })
        },
        mcpHttpHost: host
      })
      const status = async (
        servers:
          | SessionCapabilityProvision['mcpServers']
          | readonly SessionCapabilityProvision['mcpServers'][number][]
      ): Promise<number> => {
        const server = servers.find(({ name }) => name.includes('notebook'))
        if (!server || !('url' in server)) throw new Error('Expected the Notebook HTTP server')
        const response = await fetch(server.url, {
          method: 'POST',
          headers: {
            ...Object.fromEntries(server.headers.map(({ name, value }) => [name, value])),
            accept: 'application/json, text/event-stream',
            'content-type': 'application/json'
          },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' })
        })
        const tools = await response.text()
        if (response.ok) expect(tools.includes('list_memory_categories')).toBe(memoryTools)
        return response.status
      }
      try {
        const provision = await owner.provision({
          stableAppSessionId: 'session',
          sessionCwd: '/workspace',
          projectId: 'project',
          framework: harnessFramework,
          nativeMcpEnabled: true,
          bridgeMcpAliasesEnabled: false,
          policy: CURRENT_PRIMARY_SESSION_CAPABILITY_POLICY
        })
        provision.commit('session')
        const before = owner.mcpServersFor('session')
        expect(await status(before)).toBe(200)

        const failure = new Error('Refresh failed')
        const request = {
          appSessionId: 'session',
          projectId: 'project',
          cwd: '/workspace',
          executionIntent: new NotebookExecutionIntent({
            projectId: 'project',
            sessionId: 'session'
          })
        }
        if (outcome === 'url failure') {
          vi.spyOn(host, 'urlFor').mockImplementationOnce(() => {
            throw failure
          })
          await expect(owner.prepareNotebookConnectionRefresh(request)).rejects.toBe(failure)
        } else {
          const refresh = await owner.prepareNotebookConnectionRefresh(request)
          expect(await status(refresh.mcpServers)).toBe(200)
          if (outcome === 'activation failure') {
            activate.mockImplementationOnce(() => {
              throw failure
            })
            expect(() => refresh.commit()).toThrow(failure)
          }
          refresh.release()
          expect(await status(refresh.mcpServers)).toBe(404)
        }

        expect(owner.mcpServersFor('session')).toBe(before)
        expect(owner.notebookCredentialFor('session')).toBe('notebook-1')
        expect(await status(before)).toBe(200)
        expect(releases[0]).not.toHaveBeenCalled()
        expect(releases[1]).toHaveBeenCalledOnce()
        expect(activate).toHaveBeenCalledTimes(outcome === 'activation failure' ? 1 : 0)
      } finally {
        owner.revokeSession('session')
        await host.close()
      }
    }
  )

  it.each(['startup', 'registration', 'url'] as const)(
    'releases a failed Notebook refresh after HTTP %s failure without changing other capabilities',
    async (failurePoint) => {
      const failure = new Error(`Notebook HTTP ${failurePoint} failed`)
      let fail = false
      const host = {
        ensureStarted: vi.fn(async () => {
          if (fail && failurePoint === 'startup') throw failure
          return { endpoint: 'http://127.0.0.1:5', token: 'host' }
        }),
        registerNotebook: vi.fn(() => {
          if (fail && failurePoint === 'registration') throw failure
        }),
        registerSkillImport: vi.fn(),
        registerReceiptScope: vi.fn(),
        urlFor: vi.fn((kind: string, id: string) => {
          if (fail && failurePoint === 'url') throw failure
          return `http://127.0.0.1:5/${kind}/${id}`
        }),
        unregister: vi.fn()
      } as unknown as AgentMcpHttpHost
      const releases = [vi.fn(), vi.fn(), vi.fn()]
      const activate = vi.fn()
      const getNotebookConnection = vi.fn(async () => {
        const index = getNotebookConnection.mock.calls.length - 1
        return {
          endpoint: 'http://127.0.0.1:1',
          token: `notebook-${index + 1}`,
          release: releases[index],
          deferExecution: () => activate
        }
      })
      const skillRelease = vi.fn()
      const getSkillConnection = vi.fn(async () => ({
        endpoint: 'http://127.0.0.1:2',
        token: 'skill',
        release: skillRelease
      }))
      const owner = createOwner({
        artifacts: undefined,
        notebook: {
          projectId: 'project',
          mcpEntryPath: '/app/main.js',
          getRpcConnection: getNotebookConnection
        },
        skillImport: { mcpEntryPath: '/app/main.js', getRpcConnection: getSkillConnection },
        mcpHttpHost: host
      })
      const provision = await owner.provision({
        stableAppSessionId: 'session',
        sessionCwd: '/workspace',
        projectId: 'project',
        framework: harnessFramework,
        nativeMcpEnabled: true,
        bridgeMcpAliasesEnabled: false,
        policy: CURRENT_PRIMARY_SESSION_CAPABILITY_POLICY
      })
      provision.commit('session')
      const before = owner.mcpServersFor('session')
      const request = {
        appSessionId: 'session',
        projectId: 'project',
        cwd: '/workspace',
        executionIntent: new NotebookExecutionIntent({ projectId: 'project', sessionId: 'session' })
      }

      fail = true
      await expect(owner.prepareNotebookConnectionRefresh(request)).rejects.toBe(failure)
      expect(releases[1]).toHaveBeenCalledOnce()
      expect(releases[0]).not.toHaveBeenCalled()
      expect(activate).not.toHaveBeenCalled()
      expect(owner.mcpServersFor('session')).toBe(before)
      expect(owner.notebookCredentialFor('session')).toBe('notebook-1')
      expect(getSkillConnection).toHaveBeenCalledOnce()
      expect(skillRelease).not.toHaveBeenCalled()
      expect(host.unregister).not.toHaveBeenCalled()

      fail = false
      const refresh = await owner.prepareNotebookConnectionRefresh(request)
      refresh.commit()
      expect(owner.notebookCredentialFor('session')).toBe('notebook-3')
      expect(releases[0]).toHaveBeenCalledOnce()
      expect(releases[1]).toHaveBeenCalledOnce()
      expect(releases[2]).not.toHaveBeenCalled()
      expect(activate).toHaveBeenCalledOnce()
      expect(getSkillConnection).toHaveBeenCalledOnce()
      expect(skillRelease).not.toHaveBeenCalled()
      for (const server of before.filter(({ name }) => !name.includes('notebook')))
        expect(refresh.mcpServers.find(({ name }) => name === server.name)).toBe(server)
    }
  )

  it('binds Web authority to committed primary host routes and revokes it', async () => {
    const host = new AgentMcpHttpHost()
    const owner = createOwner({
      artifacts: undefined,
      notebook: undefined,
      skillImport: undefined,
      web: { handlerFor: () => ({ fetchPage: vi.fn() }) },
      mcpHttpHost: host
    })
    try {
      for (const [id, policy] of [
        ['primary', CURRENT_PRIMARY_SESSION_CAPABILITY_POLICY],
        ['reviewer', REVIEWER_SESSION_CAPABILITY_POLICY],
        ['side', SIDE_CHAT_SESSION_CAPABILITY_POLICY]
      ] as const) {
        const provision = await owner.provision({
          stableAppSessionId: id,
          framework: harnessFramework,
          nativeMcpEnabled: true,
          bridgeMcpAliasesEnabled: false,
          policy,
          sessionCwd: '/workspace',
          projectId: 'project'
        })
        expect(owner.webToolOperationFor(id, 'open-science-web/web_fetch')).toBeUndefined()
        provision.commit(id)
        expect(owner.webToolOperationFor(id, 'open-science-web/web_fetch')).toBe(
          id === 'primary' ? 'fetch' : undefined
        )
        expect(owner.webToolOperationFor('other', 'open-science-web/web_fetch')).toBeUndefined()
        expect(owner.webToolOperationFor(id, 'external/web_fetch')).toBeUndefined()
        owner.revokeSession(id)
        expect(owner.webToolOperationFor(id, 'open-science-web/web_fetch')).toBeUndefined()
      }
    } finally {
      await host.close()
    }
  })

  it('rejects stale Web URLs and restores the exact committed route on rollback', async () => {
    const host = new AgentMcpHttpHost()
    const owner = createOwner({
      artifacts: undefined,
      notebook: undefined,
      skillImport: undefined,
      web: { handlerFor: () => ({ fetchPage: vi.fn() }) },
      mcpHttpHost: host
    })
    const request = {
      stableAppSessionId: 'web-session',
      framework: harnessFramework,
      nativeMcpEnabled: true,
      bridgeMcpAliasesEnabled: false,
      policy: CURRENT_PRIMARY_SESSION_CAPABILITY_POLICY,
      sessionCwd: '/workspace',
      projectId: 'project'
    }
    try {
      const first = await owner.provision(request)
      first.commit('web-session')
      const oldUrl = host.urlFor('web', 'web-session')
      const { token } = await host.ensureStarted()
      const status = async (url: string): Promise<number> =>
        (
          await fetch(url, {
            method: 'POST',
            headers: {
              authorization: `Bearer ${token}`,
              'content-type': 'application/json',
              accept: 'application/json, text/event-stream'
            },
            body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} })
          })
        ).status
      expect(await status(oldUrl)).toBe(200)
      const second = await owner.provision(request)
      const newUrl = host.urlFor('web', 'web-session')
      expect(newUrl).not.toBe(oldUrl)
      expect(owner.webToolOperationFor('web-session', 'open-science-web/web_fetch')).toBeUndefined()
      expect(await status(oldUrl)).toBe(404)
      await second.release({ ownsStableIdentity: true })
      expect(host.urlFor('web', 'web-session')).toBe(oldUrl)
      expect(await status(oldUrl)).toBe(200)
      expect(await status(newUrl)).toBe(404)
      expect(owner.webToolOperationFor('web-session', 'open-science-web/web_fetch')).toBe('fetch')
    } finally {
      owner.revokeSession('web-session')
      await host.close()
    }
  })

  it('admits Schedule identities only for a committed primary provision', async () => {
    const host = {
      ensureStarted: vi.fn(async () => ({ endpoint: 'http://127.0.0.1:5', token: 'host' })),
      registerSchedule: vi.fn(() => 'http://127.0.0.1:5/schedule/session'),
      captureScheduleRoute: vi.fn(),
      unregister: vi.fn()
    } as unknown as AgentMcpHttpHost
    const owner = createOwner({
      artifacts: undefined,
      notebook: undefined,
      skillImport: undefined,
      schedules: { server: vi.fn() } as unknown as ScheduleMcp,
      mcpHttpHost: host
    })
    for (const [id, policy] of [
      ['primary', CURRENT_PRIMARY_SESSION_CAPABILITY_POLICY],
      ['side-chat', SIDE_CHAT_SESSION_CAPABILITY_POLICY]
    ] as const) {
      const provision = await owner.provision({
        stableAppSessionId: id,
        framework: claudeCodeFramework,
        nativeMcpEnabled: true,
        bridgeMcpAliasesEnabled: false,
        policy,
        sessionCwd: '/workspace',
        projectId: 'project'
      })
      expect(owner.piPermissionCapabilitiesFor(id)).toBeUndefined()
      provision.commit(id)
      expect([...owner.piPermissionCapabilitiesFor(id)!.allowedToolIdentities].sort()).toEqual(
        id === 'primary'
          ? Object.keys(scheduleToolInputs)
              .map((tool) => `${SCHEDULE_MCP_NAME}/${tool}`)
              .sort()
          : []
      )
      owner.revokeSession(id)
      expect(owner.piPermissionCapabilitiesFor(id)).toBeUndefined()
    }
  })

  it.each([false, true])(
    'restores the committed Schedule URL after replacement provisioning rolls back (Notebook refresh: %s)',
    async (refreshNotebook) => {
      const host = new AgentMcpHttpHost()
      let notebookSequence = 0
      const owner = createOwner({
        artifacts: undefined,
        notebook: refreshNotebook
          ? {
              projectId: 'project-1',
              mcpEntryPath: '/app/main.js',
              getRpcConnection: async () => ({
                endpoint: 'http://127.0.0.1:1',
                token: `notebook-${++notebookSequence}`
              })
            }
          : undefined,
        skillImport: undefined,
        schedules: {
          server: () => new McpServer({ name: SCHEDULE_MCP_NAME, version: '1' })
        } as unknown as ScheduleMcp,
        mcpHttpHost: host
      })
      const provision = (): Promise<SessionCapabilityProvision> =>
        owner.provision({
          stableAppSessionId: 'session-1',
          framework: codexFramework,
          nativeMcpEnabled: true,
          bridgeMcpAliasesEnabled: false,
          policy: CURRENT_PRIMARY_SESSION_CAPABILITY_POLICY,
          sessionCwd: '/workspace',
          projectId: 'project-1'
        })
      const status = async (candidate: Awaited<ReturnType<typeof provision>>): Promise<number> => {
        const server = candidate.mcpServers.find((server) => server.name === SCHEDULE_MCP_NAME)
        if (!server || !('url' in server)) throw new Error('Expected the Schedule HTTP server')
        const response = await fetch(server.url, {
          method: 'POST',
          headers: {
            ...Object.fromEntries(server.headers.map(({ name, value }) => [name, value])),
            accept: 'application/json, text/event-stream',
            'content-type': 'application/json'
          },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'initialize',
            params: {
              protocolVersion: '2025-03-26',
              capabilities: {},
              clientInfo: { name: 'schedule-test', version: '1' }
            }
          })
        })
        await response.text()
        return response.status
      }
      try {
        const committed = await provision()
        committed.commit('session-1')
        expect(await status(committed)).toBe(200)
        if (refreshNotebook) {
          expect(owner.notebookCredentialFor('session-1')).toBe('notebook-1')
          const intent = new NotebookExecutionIntent({
            projectId: 'project-1',
            sessionId: 'session-1'
          })
          const refreshed = await owner.prepareNotebookConnectionRefresh({
            appSessionId: 'session-1',
            projectId: 'project-1',
            cwd: '/workspace',
            executionIntent: intent
          })
          refreshed.commit()
          expect(owner.notebookCredentialFor('session-1')).toBe('notebook-2')
          expect(owner.notebookExecutionIntentFor('session-1')).toBe(intent)
          // The refreshed credential lives in the host route; the agent receives a new route URL.
          const notebookUrl = (servers: readonly unknown[] | undefined): string | undefined =>
            (
              servers?.find(
                (server) => (server as { name?: string }).name === 'open-science-notebook'
              ) as { url?: string } | undefined
            )?.url
          expect(notebookUrl(owner.mcpServersFor('session-1'))).toBeDefined()
          expect(notebookUrl(owner.mcpServersFor('session-1'))).not.toBe(
            notebookUrl(committed.mcpServers)
          )
          expect(await status(committed)).toBe(200)
        }
        const replacement = await provision()
        expect(await status(replacement)).toBe(200)
        await replacement.release({ ownsStableIdentity: true })
        expect(await status(committed)).toBe(200)
        expect(await status(replacement)).toBe(404)
        if (refreshNotebook) expect(owner.notebookCredentialFor('session-1')).toBe('notebook-2')
      } finally {
        owner.revokeSession('session-1')
        await host.close()
      }
    }
  )

  it('releases provisional and committed HTTP Skill loaders without revoking a successor', async () => {
    const releases: ReturnType<typeof vi.fn>[] = []
    const host = {
      ensureStarted: vi.fn(async () => ({ endpoint: 'http://127.0.0.1:5', token: 'host' })),
      registerNotebook: vi.fn(),
      registerReceiptScope: vi.fn(),
      urlFor: vi.fn((kind: string, id: string) => `http://127.0.0.1:5/${kind}/${id}`),
      unregister: vi.fn(),
      registerSkillRuntime: vi.fn(() => {
        const release = vi.fn()
        releases.push(release)
        return {
          routingId: `skills-${releases.length}`,
          server: {
            type: 'http',
            name: 'skills',
            url: `http://127.0.0.1:5/skills/${releases.length}`,
            headers: []
          },
          release
        }
      })
    } as unknown as AgentMcpHttpHost
    const owner = createOwner({ artifacts: undefined, skillImport: undefined, mcpHttpHost: host })
    const prepare = async (): Promise<Awaited<ReturnType<typeof owner.provision>>> => {
      const provision = await owner.provision({
        stableAppSessionId: 'session',
        sessionCwd: process.cwd(),
        projectId: 'project',
        framework: harnessFramework,
        nativeMcpEnabled: true,
        bridgeMcpAliasesEnabled: false,
        policy: CURRENT_PRIMARY_SESSION_CAPABILITY_POLICY
      })
      provision.includeFrameworkMcpServers([
        createSkillRuntimeAcpServerConfig({
          command: process.execPath,
          entryPath: resolve('entry.js'),
          root: resolve('skills')
        })
      ])
      return provision
    }
    const first = await prepare()
    first.commit('session')
    expect(host.registerReceiptScope).toHaveBeenCalledWith(
      'skills-1',
      JSON.stringify(['project', 'session', 'skills']),
      'skills'
    )
    expect(host.registerReceiptScope).toHaveBeenCalledWith(
      'session',
      JSON.stringify(['project', 'session', 'notebook']),
      'notebook'
    )
    const rolledBack = await prepare()
    await rolledBack.release({ ownsStableIdentity: false })
    expect(releases[0]).not.toHaveBeenCalled()
    expect(releases[1]).toHaveBeenCalledOnce()
    const next = await prepare()
    next.commit('session')
    expect(releases[0]).toHaveBeenCalledOnce()
    await first.release({ ownsStableIdentity: false })
    expect(releases[2]).not.toHaveBeenCalled()
    owner.revokeSession('session')
    expect(releases[2]).toHaveBeenCalledOnce()
  })
  it('converts an owned Skill runtime for a stdio-less framework without built-in MCP servers', async () => {
    const registerSkillRuntime = vi.fn(() => ({
      routingId: 'skills-only',
      server: {
        type: 'http' as const,
        name: 'skills',
        url: 'http://127.0.0.1:5/skills/skills-only',
        headers: []
      },
      release: vi.fn()
    }))
    const host = {
      ensureStarted: vi.fn(async () => ({ endpoint: 'http://127.0.0.1:5', token: 'host' })),
      registerSkillRuntime,
      registerReceiptScope: vi.fn(),
      unregister: vi.fn()
    } as unknown as AgentMcpHttpHost
    const owner = createOwner({
      artifacts: undefined,
      notebook: undefined,
      skillImport: undefined,
      mcpHttpHost: host
    })
    const provision = await owner.provision({
      framework: harnessFramework,
      nativeMcpEnabled: true,
      bridgeMcpAliasesEnabled: false,
      policy: CURRENT_PRIMARY_SESSION_CAPABILITY_POLICY,
      sessionCwd: '/workspace',
      projectId: 'project-1'
    })
    const built = provision.includeFrameworkMcpServers([
      createSkillRuntimeAcpServerConfig({
        command: process.execPath,
        entryPath: resolve('entry.js'),
        root: resolve('skills')
      })
    ])
    expect(registerSkillRuntime).toHaveBeenCalledOnce()
    expect(built.mcpServers).toEqual([
      {
        type: 'http',
        name: 'skills',
        url: 'http://127.0.0.1:5/skills/skills-only',
        headers: []
      }
    ])
    expect(built.descriptor.transport).toBe('http')
  })
  it.each([codexFramework, claudeCodeFramework, codeBuddyFramework, opencodeFramework] as const)(
    'serves the delegated Skill loader over HTTP for $id instead of a stdio helper',
    async (framework) => {
      const registerSkillRuntime = vi.fn(() => ({
        routingId: 'skills-delegate',
        server: {
          type: 'http' as const,
          name: 'skills',
          url: 'http://127.0.0.1:5/skills/skills-delegate',
          headers: []
        },
        release: vi.fn()
      }))
      const host = {
        ensureStarted: vi.fn(async () => ({ endpoint: 'http://127.0.0.1:5', token: 'host' })),
        registerSkillRuntime,
        registerReceiptScope: vi.fn(),
        unregister: vi.fn()
      } as unknown as AgentMcpHttpHost
      const owner = createOwner({
        artifacts: undefined,
        notebook: undefined,
        skillImport: undefined,
        mcpHttpHost: host
      })
      const provision = await owner.provision({
        framework,
        nativeMcpEnabled: true,
        bridgeMcpAliasesEnabled: false,
        policy: CURRENT_PRIMARY_SESSION_CAPABILITY_POLICY,
        sessionCwd: '/workspace',
        projectId: 'project-1'
      })
      const built = provision.includeFrameworkMcpServers([
        createSkillRuntimeAcpServerConfig({
          command: process.execPath,
          entryPath: resolve('entry.js'),
          root: resolve('skills')
        })
      ])
      expect(registerSkillRuntime).toHaveBeenCalledOnce()
      expect(built.mcpServers).toEqual([
        {
          type: 'http',
          name: 'skills',
          url: 'http://127.0.0.1:5/skills/skills-delegate',
          headers: []
        }
      ])
    }
  )

  it('rejects a stdio Skill loader when the framework cannot spawn stdio MCP and no host exists', async () => {
    const owner = createOwner({
      artifacts: undefined,
      notebook: undefined,
      skillImport: undefined,
      mcpHttpHost: undefined
    })
    const provision = await owner.provision({
      framework: { ...opencodeFramework, acceptsStdioMcp: false },
      nativeMcpEnabled: true,
      bridgeMcpAliasesEnabled: false,
      policy: CURRENT_PRIMARY_SESSION_CAPABILITY_POLICY,
      sessionCwd: '/workspace',
      projectId: 'project-1'
    })
    expect(() =>
      provision.includeFrameworkMcpServers([
        createSkillRuntimeAcpServerConfig({
          command: process.execPath,
          entryPath: resolve('entry.js'),
          root: resolve('skills')
        })
      ])
    ).toThrow('Skill HTTP host is unavailable')
  })

  it.each([
    [claudeCodeFramework, 'open-science-library'],
    [codexFramework, 'open-science-library'],
    [codeBuddyFramework, 'open-science-library'],
    [opencodeFramework, 'open_science_library']
  ] as const)(
    'always mounts the Literature Library for a primary %s Session',
    async (framework, modelFacingName) => {
      const registerLiteratureLibrary = vi.fn()
      const handlerFor = vi.fn(() => ({
        searchLibrary: vi.fn(async () => ({ items: [], totalCount: 0, hasMore: false })),
        readAbstract: vi.fn(async () => undefined),
        readPdf: vi.fn(async () => undefined),
        saveToInbox: vi.fn(async () => ({ results: [] }))
      }))
      const host = {
        ensureStarted: vi.fn(async () => ({ endpoint: 'http://127.0.0.1:5', token: 'host' })),
        registerLiteratureLibrary,
        urlFor: vi.fn(
          (kind: string, routingId: string) => `http://127.0.0.1:5/${kind}/${routingId}`
        ),
        unregister: vi.fn(),
        clear: vi.fn(),
        close: vi.fn()
      } as unknown as AgentMcpHttpHost
      const owner = createOwner({
        artifacts: undefined,
        notebook: undefined,
        skillImport: undefined,
        library: { handlerFor },
        mcpHttpHost: host
      })

      const provision = await owner.provision({
        stableAppSessionId: 'session-1',
        framework,
        nativeMcpEnabled: true,
        bridgeMcpAliasesEnabled: false,
        policy: CURRENT_PRIMARY_SESSION_CAPABILITY_POLICY,
        sessionCwd: '/workspace',
        projectId: 'project-1'
      })

      expect(provision.descriptor).toMatchObject({
        capabilities: ['literature-library'],
        canonicalMcpServerNames: ['open-science-library'],
        modelFacingMcpServerNames: [modelFacingName]
      })
      expect(provision.mcpServers).toEqual([
        expect.objectContaining({ type: 'http', name: modelFacingName })
      ])
      expect(handlerFor).toHaveBeenCalledWith('session-1', 'project-1', '/workspace')
      expect(registerLiteratureLibrary).toHaveBeenCalledWith(
        'session-1',
        expect.objectContaining({
          searchLibrary: expect.any(Function),
          readAbstract: expect.any(Function),
          readPdf: expect.any(Function),
          saveToInbox: expect.any(Function)
        })
      )
    }
  )

  it('marks delegated Notebook MCP processes as ineligible for memory tools', async () => {
    const owner = createOwner({
      artifacts: undefined,
      skillImport: undefined,
      notebook: {
        projectId: 'project',
        mcpEntryPath: '/app/main.js',
        memoryTools: false,
        getRpcConnection: async () => ({ endpoint: 'http://127.0.0.1:1', token: 'delegate' })
      }
    })
    const provision = await owner.provision({
      stableAppSessionId: 'delegate-session',
      framework: opencodeFramework,
      nativeMcpEnabled: true,
      bridgeMcpAliasesEnabled: false,
      policy: CURRENT_PRIMARY_SESSION_CAPABILITY_POLICY,
      sessionCwd: '/workspace/delegate',
      projectId: 'project'
    })
    const notebook = provision.mcpServers.find((server) => server.name === 'open_science_notebook')

    expect(notebook && 'env' in notebook ? notebook.env : []).toContainEqual({
      name: 'OPEN_SCIENCE_NOTEBOOK_MEMORY_TOOLS',
      value: '0'
    })
  })

  it('binds first-turn Literature routing to the provider Session after session/new', async () => {
    const registerLiterature = vi.fn()
    const isEnabled = vi.fn(async () => false)
    const handlerFor = vi.fn(() => ({ readDocument: vi.fn() }))
    const host = {
      ensureStarted: vi.fn(async () => ({ endpoint: 'http://127.0.0.1:5', token: 'host' })),
      registerLiterature,
      urlFor: vi.fn((kind: string, routingId: string) => `http://127.0.0.1:5/${kind}/${routingId}`),
      unregister: vi.fn(),
      clear: vi.fn(),
      close: vi.fn()
    } as unknown as AgentMcpHttpHost
    const owner = createOwner({
      artifacts: undefined,
      notebook: undefined,
      skillImport: undefined,
      literature: {
        isEnabled,
        handlerFor
      },
      mcpHttpHost: host
    })

    const provision = await owner.provision({
      framework: claudeCodeFramework,
      nativeMcpEnabled: true,
      bridgeMcpAliasesEnabled: false,
      policy: CURRENT_PRIMARY_SESSION_CAPABILITY_POLICY,
      sessionCwd: '/workspace',
      projectId: 'project-1',
      literatureEnabled: true
    })
    provision.commit('session-1')

    expect(provision.descriptor.capabilities).toContain('literature')
    expect(handlerFor).toHaveBeenLastCalledWith('session-1', 'project-1')
    expect(registerLiterature).toHaveBeenCalledTimes(2)
    expect(isEnabled).not.toHaveBeenCalled()
  })

  it('does not read persistent Literature authority through a provisional routing alias', async () => {
    const isEnabled = vi.fn(async () => false)
    const host = {
      ensureStarted: vi.fn(async () => ({ endpoint: 'http://127.0.0.1:5', token: 'host' })),
      registerLiterature: vi.fn(),
      urlFor: vi.fn((kind: string, routingId: string) => `http://127.0.0.1:5/${kind}/${routingId}`),
      unregister: vi.fn(),
      clear: vi.fn(),
      close: vi.fn()
    } as unknown as AgentMcpHttpHost
    const owner = createOwner({
      artifacts: undefined,
      notebook: undefined,
      skillImport: undefined,
      literature: { isEnabled, handlerFor: () => ({ readDocument: vi.fn() }) },
      mcpHttpHost: host
    })

    await owner.provision({
      framework: claudeCodeFramework,
      nativeMcpEnabled: true,
      bridgeMcpAliasesEnabled: false,
      policy: CURRENT_PRIMARY_SESSION_CAPABILITY_POLICY,
      sessionCwd: '/workspace',
      projectId: 'project-1'
    })

    expect(isEnabled).not.toHaveBeenCalled()
  })

  it('reads persistent Literature authority with the stable App Session ID', async () => {
    const isEnabled = vi.fn(async () => true)
    const host = {
      ensureStarted: vi.fn(async () => ({ endpoint: 'http://127.0.0.1:5', token: 'host' })),
      registerLiterature: vi.fn(),
      urlFor: vi.fn((kind: string, routingId: string) => `http://127.0.0.1:5/${kind}/${routingId}`),
      unregister: vi.fn(),
      clear: vi.fn(),
      close: vi.fn()
    } as unknown as AgentMcpHttpHost
    const owner = createOwner({
      artifacts: undefined,
      notebook: undefined,
      skillImport: undefined,
      literature: { isEnabled, handlerFor: () => ({ readDocument: vi.fn() }) },
      mcpHttpHost: host
    })

    const provision = await owner.provision({
      stableAppSessionId: 'session-1',
      framework: claudeCodeFramework,
      nativeMcpEnabled: true,
      bridgeMcpAliasesEnabled: false,
      policy: CURRENT_PRIMARY_SESSION_CAPABILITY_POLICY,
      sessionCwd: '/workspace',
      projectId: 'project-1'
    })

    expect(isEnabled).toHaveBeenCalledExactlyOnceWith('session-1', 'project-1')
    expect(provision.descriptor.capabilities).toContain('literature')
  })

  it('keeps concurrent first-turn Literature routes distinct within one millisecond', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_234)
    const host = {
      ensureStarted: vi.fn(async () => ({ endpoint: 'http://127.0.0.1:5', token: 'host' })),
      registerLiterature: vi.fn(),
      urlFor: vi.fn((kind: string, routingId: string) => `http://127.0.0.1:5/${kind}/${routingId}`),
      unregister: vi.fn(),
      clear: vi.fn(),
      close: vi.fn()
    } as unknown as AgentMcpHttpHost
    const owner = createOwner({
      artifacts: undefined,
      notebook: undefined,
      skillImport: undefined,
      literature: {
        isEnabled: vi.fn(async () => false),
        handlerFor: () => ({ readDocument: vi.fn() })
      },
      mcpHttpHost: host
    })
    const request = {
      framework: claudeCodeFramework,
      nativeMcpEnabled: true,
      bridgeMcpAliasesEnabled: false,
      policy: CURRENT_PRIMARY_SESSION_CAPABILITY_POLICY,
      sessionCwd: '/workspace',
      projectId: 'project-1',
      literatureEnabled: true
    } as const

    const [first, second] = await Promise.all([owner.provision(request), owner.provision(request)])

    expect(() => first.commit('session-1')).not.toThrow()
    expect(() => second.commit('session-2')).not.toThrow()
  })

  it.each([
    [claudeCodeFramework, 'open-science-literature'],
    [codexFramework, 'open-science-literature'],
    [opencodeFramework, 'open_science_literature']
  ] as const)(
    'mounts Literature once enabled and keeps it in the capability descriptor for %s',
    async (framework, modelFacingName) => {
      const registerLiterature = vi.fn()
      const host = {
        ensureStarted: vi.fn(async () => ({ endpoint: 'http://127.0.0.1:5', token: 'host' })),
        registerLiterature,
        urlFor: vi.fn(
          (kind: string, routingId: string) => `http://127.0.0.1:5/${kind}/${routingId}`
        ),
        unregister: vi.fn(),
        clear: vi.fn(),
        close: vi.fn()
      } as unknown as AgentMcpHttpHost
      const owner = createOwner({
        artifacts: undefined,
        notebook: undefined,
        skillImport: undefined,
        literature: {
          isEnabled: vi.fn(async () => false),
          handlerFor: () => ({ readDocument: vi.fn() })
        },
        mcpHttpHost: host
      })

      const disabled = await owner.provision({
        stableAppSessionId: 'session-1',
        framework,
        nativeMcpEnabled: true,
        bridgeMcpAliasesEnabled: false,
        policy: CURRENT_PRIMARY_SESSION_CAPABILITY_POLICY,
        sessionCwd: '/workspace',
        projectId: 'project-1'
      })
      expect(disabled.mcpServers).toEqual([])
      expect(owner.enableLiterature('session-1')).toBe(true)

      const enabled = await owner.provision({
        stableAppSessionId: 'session-1',
        framework,
        nativeMcpEnabled: true,
        bridgeMcpAliasesEnabled: false,
        policy: CURRENT_PRIMARY_SESSION_CAPABILITY_POLICY,
        sessionCwd: '/workspace',
        projectId: 'project-1'
      })

      expect(enabled.descriptor).toMatchObject({
        capabilities: ['literature'],
        canonicalMcpServerNames: ['open-science-literature'],
        modelFacingMcpServerNames: [modelFacingName]
      })
      expect(enabled.mcpServers).toEqual([
        expect.objectContaining({ type: 'http', name: modelFacingName })
      ])
      expect(registerLiterature).toHaveBeenCalledWith(
        'session-1',
        expect.objectContaining({ readDocument: expect.any(Function) })
      )
    }
  )

  it('removes Literature from the next provider capability projection when disabled', async () => {
    const host = {
      ensureStarted: vi.fn(async () => ({ endpoint: 'http://127.0.0.1:5', token: 'host' })),
      registerLiterature: vi.fn(),
      urlFor: vi.fn((kind: string, routingId: string) => `http://127.0.0.1:5/${kind}/${routingId}`),
      unregister: vi.fn(),
      clear: vi.fn(),
      close: vi.fn()
    } as unknown as AgentMcpHttpHost
    const owner = createOwner({
      artifacts: undefined,
      notebook: undefined,
      skillImport: undefined,
      literature: {
        isEnabled: vi.fn(async () => false),
        handlerFor: () => ({ readDocument: vi.fn() })
      },
      mcpHttpHost: host
    })
    const enabled = await owner.provision({
      stableAppSessionId: 'session-1',
      framework: codexFramework,
      nativeMcpEnabled: true,
      bridgeMcpAliasesEnabled: false,
      policy: CURRENT_PRIMARY_SESSION_CAPABILITY_POLICY,
      sessionCwd: '/workspace',
      projectId: 'project-1',
      literatureEnabled: true
    })
    enabled.commit('session-1')

    expect(owner.disableLiterature('session-1')).toBe(true)
    const disabled = await owner.provision({
      stableAppSessionId: 'session-1',
      framework: codexFramework,
      nativeMcpEnabled: true,
      bridgeMcpAliasesEnabled: false,
      policy: CURRENT_PRIMARY_SESSION_CAPABILITY_POLICY,
      sessionCwd: '/workspace',
      projectId: 'project-1'
    })

    expect(disabled.descriptor.capabilities).not.toContain('literature')
    expect(disabled.mcpServers).toEqual([])
  })

  it('restores the committed Literature route when replacement provisioning is released', async () => {
    const registerLiterature = vi.fn()
    const unregister = vi.fn()
    const handlerFor = vi.fn(() => ({ readDocument: vi.fn() }))
    const host = {
      ensureStarted: vi.fn(async () => ({ endpoint: 'http://127.0.0.1:5', token: 'host' })),
      registerLiterature,
      urlFor: vi.fn((kind: string, routingId: string) => `http://127.0.0.1:5/${kind}/${routingId}`),
      unregister,
      clear: vi.fn(),
      close: vi.fn()
    } as unknown as AgentMcpHttpHost
    const owner = createOwner({
      artifacts: undefined,
      notebook: undefined,
      skillImport: undefined,
      literature: { isEnabled: vi.fn(async () => false), handlerFor },
      mcpHttpHost: host
    })
    const enabled = await owner.provision({
      stableAppSessionId: 'session-1',
      framework: codexFramework,
      nativeMcpEnabled: true,
      bridgeMcpAliasesEnabled: false,
      policy: CURRENT_PRIMARY_SESSION_CAPABILITY_POLICY,
      sessionCwd: '/workspace',
      projectId: 'project-1',
      literatureEnabled: true
    })
    enabled.commit('session-1')
    registerLiterature.mockClear()

    expect(owner.disableLiterature('session-1')).toBe(true)
    const replacement = await owner.provision({
      stableAppSessionId: 'session-1',
      framework: codexFramework,
      nativeMcpEnabled: true,
      bridgeMcpAliasesEnabled: false,
      policy: CURRENT_PRIMARY_SESSION_CAPABILITY_POLICY,
      sessionCwd: '/workspace',
      projectId: 'project-1'
    })
    replacement.release({ ownsStableIdentity: true })

    expect(unregister).toHaveBeenCalledWith('session-1')
    expect(registerLiterature).toHaveBeenCalledWith(
      'session-1',
      expect.objectContaining({ readDocument: expect.any(Function) })
    )
    expect(handlerFor).toHaveBeenLastCalledWith('session-1', 'project-1')
  })

  it('uses an execution-owned Artifact handoff file for a delegated runtime', async () => {
    const owner = createOwner({
      artifacts: {
        dataRoot: '/data',
        projectId: 'project',
        mcpEntryPath: '/app/main.js',
        currentRunFile: '/data/delegated/executions/attempt-1.json'
      },
      notebook: undefined,
      skillImport: undefined
    })

    const provision = await owner.provision({
      stableAppSessionId: 'provider-child-session',
      framework: opencodeFramework,
      nativeMcpEnabled: true,
      bridgeMcpAliasesEnabled: false,
      policy: CURRENT_PRIMARY_SESSION_CAPABILITY_POLICY,
      sessionCwd: '/workspace/child',
      projectId: 'project-1'
    })
    const artifact = provision.mcpServers.find((server) => server.name === 'open_science_artifacts')

    expect(artifact && 'env' in artifact ? artifact.env : []).toContainEqual({
      name: 'OPEN_SCIENCE_ARTIFACT_CURRENT_RUN_FILE',
      value: '/data/delegated/executions/attempt-1.json'
    })
  })

  it.each([claudeCodeFramework, codexFramework, codeBuddyFramework, opencodeFramework])(
    'serves every built-in tool for $id through the HTTP host instead of stdio helpers',
    async (framework) => {
      const host = new AgentMcpHttpHost()
      const owner = createOwner({
        artifacts: {
          dataRoot: '/data',
          projectId: 'project',
          mcpEntryPath: '/app/main.js',
          imageMcp: { getPresetId: async () => imageEditPreset }
        },
        skillImport: {
          mcpEntryPath: '/app/main.js',
          isEnabled: async () => true,
          getRpcConnection: async () => ({ endpoint: 'http://127.0.0.1:2', token: 'skill' })
        },
        plan: {
          mcpEntryPath: '/app/main.js',
          getRpcConnection: async () => ({ endpoint: 'http://127.0.0.1:4', token: 'plan' })
        },
        mcpHttpHost: host
      })
      try {
        const provision = await owner.provision({
          stableAppSessionId: 'session-http-tools',
          framework,
          nativeMcpEnabled: true,
          bridgeMcpAliasesEnabled: false,
          policy: CURRENT_PRIMARY_SESSION_CAPABILITY_POLICY,
          sessionCwd: '/workspace',
          projectId: 'project'
        })
        expect(provision.descriptor.transport).toBe('http')
        expect(provision.mcpServers.filter((server) => 'command' in server)).toEqual([])
        expect(provision.descriptor.capabilities).toEqual(
          expect.arrayContaining(['artifacts', 'images', 'notebook', 'skill-import', 'plan'])
        )
      } finally {
        await host.close()
      }
    }
  )

  it('mounts image tools only when an image model is configured', async () => {
    const request = {
      stableAppSessionId: 'session-images',
      framework: claudeCodeFramework,
      nativeMcpEnabled: true,
      bridgeMcpAliasesEnabled: false,
      policy: CURRENT_PRIMARY_SESSION_CAPABILITY_POLICY,
      sessionCwd: '/workspace',
      projectId: 'project'
    } as const
    const disabled = await createOwner().provision(request)
    expect(disabled.mcpServers.map((server) => server.name)).not.toContain('open-science-images')

    const enabled = await createOwner({
      artifacts: {
        dataRoot: '/data',
        projectId: 'project',
        mcpEntryPath: '/app/main.js',
        imageMcp: { getPresetId: async () => imageEditPreset }
      }
    }).provision(request)
    expect(enabled.mcpServers.map((server) => server.name)).toContain('open-science-images')
    expect(enabled.descriptor.capabilities).toContain('images')
    const image = enabled.mcpServers.find((server) => server.name === 'open-science-images')
    expect(image && 'env' in image ? image.env : []).toContainEqual({
      name: 'OPEN_SCIENCE_IMAGE_PRESET_ID',
      value: imageEditPreset
    })
  })

  it('refreshes image guidance availability when configuration changes without skill import', async () => {
    let presetId: string | undefined
    const owner = createOwner({
      skillImport: undefined,
      artifacts: {
        dataRoot: '/data',
        projectId: 'project',
        mcpEntryPath: '/app/main.js',
        imageMcp: { getPresetId: async () => presetId }
      }
    })
    const input = {
      framework: claudeCodeFramework,
      nativeMcpEnabled: true,
      bridgeMcpAliasesEnabled: false,
      policy: CURRENT_PRIMARY_SESSION_CAPABILITY_POLICY
    }
    for (const value of [undefined, imageEditPreset, undefined]) {
      presetId = value
      await owner.refreshDynamicAvailability()
      expect(owner.toolingAvailability(input).images).toBe(Boolean(value))
      expect(owner.toolingAvailability({ ...input, nativeMcpEnabled: false }).images).toBe(false)
      expect(
        owner.toolingAvailability({
          ...input,
          policy: { role: 'side-chat', delegation: 'denied' }
        }).images
      ).toBe(false)
    }
    owner.dispose()
  })

  it('keeps image bridge tools aligned with mounting, role and capability replacement', async () => {
    let configured = true
    const registerBridgeMcpSession = vi.fn()
    const unregisterBridgeMcpSession = vi.fn()
    const owner = createOwner({
      registerBridgeMcpSession,
      unregisterBridgeMcpSession,
      artifacts: {
        dataRoot: '/data',
        projectId: 'project',
        mcpEntryPath: '/app/main.js',
        imageMcp: { getPresetId: async () => (configured ? imageEditPreset : undefined) }
      }
    })
    const request = {
      stableAppSessionId: 'session-images',
      framework: codexFramework,
      nativeMcpEnabled: false,
      bridgeMcpAliasesEnabled: true,
      policy: CURRENT_PRIMARY_SESSION_CAPABILITY_POLICY,
      sessionCwd: '/workspace',
      projectId: 'project'
    }
    try {
      const primary = await owner.provision(request)
      primary.commit('session-images')
      primary.registerBridgeMcpSession?.('session-images', 'provider-1')
      expect(primary.descriptor.capabilities).toContain('images')
      expect(
        owner
          .piPermissionCapabilitiesFor('session-images')
          ?.allowedToolIdentities.has('open-science-images/generate_image')
      ).toBe(true)
      expect(
        primary.bridgeMcpTools
          ?.filter(({ namespace }) => namespace === 'mcp__open_science_images')
          .map(({ name }) => name)
      ).toEqual(['generate_image', 'edit_image'])
      for (const role of ['reviewer', 'side-chat', 'restricted-inference'] as const) {
        const restricted = await owner.provision({
          ...request,
          stableAppSessionId: role,
          policy: { role, delegation: 'denied' }
        })
        expect(restricted.descriptor.capabilities).not.toContain('images')
        expect(
          restricted.bridgeMcpTools?.some(
            ({ namespace }) => namespace === 'mcp__open_science_images'
          )
        ).toBe(false)
        expect(restricted.bridgeMcpNamespaces).toContain('mcp__open_science_images')
        await restricted.release({ ownsStableIdentity: true })
      }
      configured = false
      const replacement = await owner.provision(request)
      replacement.commit('session-images')
      replacement.registerBridgeMcpSession?.('session-images', 'provider-2')
      expect(replacement.descriptor.capabilities).not.toContain('images')
      expect(
        owner
          .piPermissionCapabilitiesFor('session-images')
          ?.allowedToolIdentities.has('open-science-images/generate_image')
      ).toBe(false)
      expect(
        replacement.bridgeMcpTools?.some(
          ({ namespace }) => namespace === 'mcp__open_science_images'
        )
      ).toBe(false)
      expect(registerBridgeMcpSession).toHaveBeenLastCalledWith(
        'provider-2',
        replacement.bridgeMcpTools,
        expect.arrayContaining(['mcp__open_science_images']),
        { projectId: 'project', sessionId: 'session-images' }
      )
      expect(unregisterBridgeMcpSession).toHaveBeenCalledWith('provider-1')
      owner.revokeSession('session-images')
      expect(unregisterBridgeMcpSession).toHaveBeenCalledWith('provider-2')
    } finally {
      owner.dispose()
    }
  })

  it('registers the image server on the HTTP MCP host', async () => {
    const registerImage = vi.fn()
    const host = {
      ensureStarted: vi.fn(async () => ({ endpoint: 'http://127.0.0.1:5', token: 'host' })),
      registerArtifact: vi.fn(),
      registerImage,
      urlFor: vi.fn((kind: string, id: string) => `http://127.0.0.1:5/${kind}/${id}`),
      registerReceiptScope: vi.fn()
    } as unknown as AgentMcpHttpHost
    const owner = createOwner({
      artifacts: {
        dataRoot: '/data',
        projectId: 'project',
        mcpEntryPath: '/app/main.js',
        imageMcp: { getPresetId: async () => imageEditPreset }
      },
      notebook: undefined,
      skillImport: undefined,
      mcpHttpHost: host
    })
    const provision = await owner.provision({
      stableAppSessionId: 'session-image-http',
      framework: harnessFramework,
      nativeMcpEnabled: true,
      bridgeMcpAliasesEnabled: false,
      policy: CURRENT_PRIMARY_SESSION_CAPABILITY_POLICY,
      sessionCwd: '/workspace',
      projectId: 'project'
    })
    expect(provision.mcpServers.map((server) => server.name)).toContain('open-science-images')
    expect(registerImage).toHaveBeenCalledWith(
      'session-image-http',
      expect.objectContaining({ presetId: imageEditPreset })
    )
    provision.commit('session-image-http')
    expect(host.registerReceiptScope).toHaveBeenCalledWith(
      'session-image-http',
      JSON.stringify(['project', 'session-image-http', 'image']),
      'image'
    )
  })

  it.each([
    [claudeCodeFramework, 'open-science-host-message'],
    [codexFramework, 'open-science-host-message'],
    [opencodeFramework, 'open_science_host_message']
  ] as const)(
    'provisions only the relationship-bound Side chat message tool for %s',
    async (framework, modelFacingName) => {
      const sendMessage = vi.fn()
      const registerHostMessage = vi.fn()
      const host = {
        ensureStarted: vi.fn(async () => ({ endpoint: 'http://127.0.0.1:3', token: 'host' })),
        registerHostMessage,
        urlFor: vi.fn(
          (kind: string, routingId: string) => `http://127.0.0.1:3/${kind}/${routingId}`
        ),
        unregister: vi.fn(),
        clear: vi.fn(),
        close: vi.fn()
      } as unknown as AgentMcpHttpHost
      const owner = createOwner({
        artifacts: undefined,
        notebook: undefined,
        skillImport: undefined,
        sideChat: { sendMessage },
        mcpHttpHost: host
      })

      const provision = await owner.provision({
        stableAppSessionId: 'side-1',
        framework,
        nativeMcpEnabled: true,
        bridgeMcpAliasesEnabled: false,
        policy: SIDE_CHAT_SESSION_CAPABILITY_POLICY,
        sessionCwd: '/empty',
        projectId: 'project-1'
      })

      expect(provision.descriptor).toMatchObject({
        role: 'side-chat',
        transport: 'http',
        capabilities: ['host-message'],
        canonicalMcpServerNames: ['open-science-host-message'],
        modelFacingMcpServerNames: [modelFacingName]
      })
      expect(provision.mcpServers).toEqual([
        expect.objectContaining({ type: 'http', name: modelFacingName })
      ])
      expect(registerHostMessage).toHaveBeenCalledWith(
        'side-1',
        expect.objectContaining({ sendMessage: expect.any(Function) })
      )
      await registerHostMessage.mock.calls[0][1].sendMessage({ target: 'main', text: 'hello' })
      expect(sendMessage).toHaveBeenCalledWith('side-1', { target: 'main', text: 'hello' })
    }
  )

  it.each([
    [claudeCodeFramework, 'open-science-plan'],
    [codexFramework, 'open-science-plan'],
    [opencodeFramework, 'open_science_plan']
  ] as const)('projects the same Session Plan tools for %s', async (framework, modelFacingName) => {
    const release = vi.fn()
    const owner = createOwner({
      artifacts: undefined,
      notebook: undefined,
      skillImport: undefined,
      plan: {
        mcpEntryPath: '/app/main.js',
        getRpcConnection: async () => ({
          endpoint: 'http://127.0.0.1:4',
          token: 'plan',
          release
        })
      }
    })
    const provision = await owner.provision({
      stableAppSessionId: 'session-1',
      framework,
      nativeMcpEnabled: true,
      bridgeMcpAliasesEnabled: false,
      policy: CURRENT_PRIMARY_SESSION_CAPABILITY_POLICY,
      sessionCwd: '/workspace',
      projectId: 'project-1'
    })

    expect(provision.descriptor).toMatchObject({
      transport: 'stdio',
      capabilities: ['plan'],
      canonicalMcpServerNames: ['open-science-plan'],
      modelFacingMcpServerNames: [modelFacingName]
    })
    provision.commit('session-1')
    owner.revokeSession('session-1')
    expect(release).toHaveBeenCalledOnce()
  })

  it('provisions the Session Plan capability over stdio with server-owned identity', async () => {
    const owner = createOwner({
      artifacts: undefined,
      notebook: undefined,
      skillImport: undefined,
      plan: {
        mcpEntryPath: '/app/main.js',
        getRpcConnection: async () => ({ endpoint: 'http://127.0.0.1:4', token: 'plan' })
      }
    })

    const provision = await owner.provision({
      stableAppSessionId: 'session-1',
      framework: { ...opencodeFramework, acceptsStdioMcp: true },
      nativeMcpEnabled: true,
      bridgeMcpAliasesEnabled: false,
      policy: CURRENT_PRIMARY_SESSION_CAPABILITY_POLICY,
      sessionCwd: '/workspace',
      projectId: 'project-1'
    })

    expect(provision.descriptor.capabilities).toEqual(['plan'])
    expect(provision.mcpServers).toEqual([
      expect.objectContaining({
        name: 'open_science_plan',
        env: expect.arrayContaining([
          { name: 'OPEN_SCIENCE_PLAN_PROJECT_ID', value: 'project-1' },
          { name: 'OPEN_SCIENCE_PLAN_SESSION_ID', value: 'session-1' }
        ])
      })
    ])
  })

  it('aliases a provisional Plan capability to the stable app Session on commit', async () => {
    const registerSessionAlias = vi.fn()
    const owner = createOwner({
      artifacts: undefined,
      notebook: undefined,
      skillImport: undefined,
      plan: {
        mcpEntryPath: '/app/main.js',
        getRpcConnection: async () => ({ endpoint: 'http://127.0.0.1:4', token: 'plan' }),
        registerSessionAlias
      }
    })

    const provision = await owner.provision({
      framework: { ...opencodeFramework, acceptsStdioMcp: true },
      nativeMcpEnabled: true,
      bridgeMcpAliasesEnabled: false,
      policy: CURRENT_PRIMARY_SESSION_CAPABILITY_POLICY,
      sessionCwd: '/workspace',
      projectId: 'project-1'
    })
    const planServer = provision.mcpServers[0]
    expect(planServer && 'env' in planServer).toBe(true)
    const provisionalId = (planServer && 'env' in planServer ? planServer.env : undefined)?.find(
      (entry) => entry.name === 'OPEN_SCIENCE_PLAN_SESSION_ID'
    )?.value
    provision.commit('session-1')

    expect(provisionalId).toMatch(/^plan-session-/u)
    expect(registerSessionAlias).toHaveBeenCalledWith(provisionalId, 'session-1')
  })

  it('commits framework MCP servers as trusted Session identities', async () => {
    const owner = createOwner({ artifacts: undefined, notebook: undefined, skillImport: undefined })
    const provision = await owner.provision({
      stableAppSessionId: 'session-1',
      framework: opencodeFramework,
      nativeMcpEnabled: true,
      bridgeMcpAliasesEnabled: false,
      policy: CURRENT_PRIMARY_SESSION_CAPABILITY_POLICY,
      sessionCwd: '/workspace',
      projectId: 'project-1'
    })
    const built = provision.includeFrameworkMcpServers([
      { name: 'skills', command: '/app/open-science', args: ['skill-runtime-mcp'], env: [] }
    ])

    expect(built.mcpServers).toEqual([
      { name: 'skills', command: '/app/open-science', args: ['skill-runtime-mcp'], env: [] }
    ])
    expect(built.descriptor).toMatchObject({
      transport: 'stdio',
      canonicalMcpServerNames: ['skills'],
      modelFacingMcpServerNames: ['skills']
    })

    provision.commit('session-1')
    expect(owner.mcpServerNamesFor('session-1')).toEqual(['skills'])
    expect(owner.mcpServersFor('session-1')).toEqual(built.mcpServers)

    owner.revokeSession('session-1')
    expect(owner.mcpServersFor('session-1')).toEqual([])
  })

  it('rejects colliding framework MCP server identities', async () => {
    const owner = createOwner({ artifacts: undefined, notebook: undefined, skillImport: undefined })
    const provision = await owner.provision({
      framework: opencodeFramework,
      nativeMcpEnabled: true,
      bridgeMcpAliasesEnabled: false,
      policy: CURRENT_PRIMARY_SESSION_CAPABILITY_POLICY,
      sessionCwd: '/workspace',
      projectId: 'project-1'
    })

    expect(() =>
      provision.includeFrameworkMcpServers([
        { name: 'skills', command: '/app/open-science', args: ['skill-runtime-mcp'], env: [] },
        { name: 'skills', command: '/app/open-science', args: ['other-mcp'], env: [] }
      ])
    ).toThrow('Framework MCP server names must be unique within the Session.')
  })

  it('refreshes preference-backed availability before backend guidance is projected', async () => {
    let skillImportEnabled = false
    const owner = createOwner({
      skillImport: {
        mcpEntryPath: '/app/main.js',
        isEnabled: async () => skillImportEnabled,
        getRpcConnection: async () => ({ endpoint: 'http://127.0.0.1:2', token: 'skill' })
      }
    })
    const input = {
      framework: opencodeFramework,
      nativeMcpEnabled: true,
      bridgeMcpAliasesEnabled: false,
      policy: CURRENT_PRIMARY_SESSION_CAPABILITY_POLICY
    }

    await owner.refreshDynamicAvailability()
    expect(owner.toolingAvailability(input).skillImport).toBe(false)

    skillImportEnabled = true
    await owner.refreshDynamicAvailability()
    expect(owner.toolingAvailability(input).skillImport).toBe(true)
  })

  it('commits a provision under the stable app identity', async () => {
    const release = vi.fn()
    const registerSessionAlias = vi.fn()
    const releaseSessionCapabilities = vi.fn()
    const owner = createOwner({
      artifacts: undefined,
      skillImport: undefined,
      notebook: {
        projectId: 'project',
        mcpEntryPath: '/app/main.js',
        getRpcConnection: async () => ({
          endpoint: 'http://127.0.0.1:1',
          token: 'notebook',
          release
        }),
        registerSessionAlias,
        releaseSessionCapabilities
      }
    })

    const provision = await owner.provision({
      stableAppSessionId: 'provider-session',
      framework: opencodeFramework,
      nativeMcpEnabled: true,
      bridgeMcpAliasesEnabled: false,
      policy: CURRENT_PRIMARY_SESSION_CAPABILITY_POLICY,
      sessionCwd: '/workspace',
      projectId: 'project'
    })

    provision.commit('app-session')

    expect(registerSessionAlias).toHaveBeenCalledWith('provider-session', 'app-session')
    expect(owner.mcpServerNamesFor('app-session')).toEqual(['open-science-notebook'])
    expect(release).not.toHaveBeenCalled()

    owner.revokeSession('app-session')
    expect(release).toHaveBeenCalledOnce()
    expect(releaseSessionCapabilities).toHaveBeenCalledWith('app-session', ['notebook'])
  })

  it('captures one immutable Shell binding for capability description, RPC and permission context', async () => {
    const selected = {
      kind: 'wsl2-bash' as const,
      profileId: 'profile-1',
      distro: 'Ubuntu-22.04',
      user: 'researcher'
    }
    const owner = createOwner({
      artifacts: undefined,
      skillImport: undefined,
      notebook: {
        projectId: 'project',
        mcpEntryPath: '/app/main.js',
        getShellRuntimeBinding: () => selected,
        getRpcConnection: async () => ({
          endpoint: 'http://127.0.0.1:1',
          token: 'notebook'
        })
      }
    })

    const provision = await owner.provision({
      stableAppSessionId: 'provider-session',
      framework: opencodeFramework,
      nativeMcpEnabled: true,
      bridgeMcpAliasesEnabled: false,
      policy: CURRENT_PRIMARY_SESSION_CAPABILITY_POLICY,
      sessionCwd: '/workspace',
      projectId: 'project'
    })
    selected.user = 'changed-after-provision'
    expect(provision).not.toHaveProperty('shellRuntime')
    expect(provision.shellRuntimeAgentContract?.sessionInstruction).toContain('WSL2 Bash')
    expect(JSON.stringify(provision.shellRuntimeAgentContract)).not.toMatch(
      /profile-1|Ubuntu-22\.04|researcher/
    )
    expect(Object.isFrozen(provision.shellRuntimeAgentContract)).toBe(true)
    provision.commit('app-session')

    const notebook = provision.mcpServers.find((server) => server.name === 'open_science_notebook')
    expect(notebook && 'env' in notebook ? notebook.env : []).toContainEqual({
      name: 'OPEN_SCIENCE_NOTEBOOK_SHELL_RUNTIME',
      value:
        '{"kind":"wsl2-bash","profileId":"profile-1","distro":"Ubuntu-22.04","user":"researcher"}'
    })
    expect(owner.shellRuntimeBindingFor('app-session')).toEqual({
      kind: 'wsl2-bash',
      profileId: 'profile-1',
      distro: 'Ubuntu-22.04',
      user: 'researcher'
    })
    expect(Object.isFrozen(owner.shellRuntimeBindingFor('app-session'))).toBe(true)
  })

  it('captures PowerShell only when the next Session capabilities are provisioned', async () => {
    let selected: ShellRuntimeBinding = {
      kind: 'wsl2-bash' as const,
      profileId: 'profile-1',
      distro: 'Ubuntu-22.04',
      user: 'researcher'
    }
    const owner = createOwner({
      artifacts: undefined,
      skillImport: undefined,
      notebook: {
        projectId: 'project',
        mcpEntryPath: '/app/main.js',
        getShellRuntimeBinding: () => selected,
        getRpcConnection: async () => ({
          endpoint: 'http://127.0.0.1:1',
          token: 'notebook'
        })
      }
    })
    const request = {
      stableAppSessionId: 'provider-session',
      framework: opencodeFramework,
      nativeMcpEnabled: true,
      bridgeMcpAliasesEnabled: false,
      policy: CURRENT_PRIMARY_SESSION_CAPABILITY_POLICY,
      sessionCwd: '/workspace',
      projectId: 'project'
    }

    const current = await owner.provision(request)
    current.commit('app-session')
    selected = { kind: 'powershell', version: '5.1' }

    expect(owner.shellRuntimeBindingFor('app-session')).toMatchObject({ kind: 'wsl2-bash' })

    owner.revokeSession('app-session')
    const refreshed = await owner.provision(request)
    refreshed.commit('app-session')

    expect(owner.shellRuntimeBindingFor('app-session')).toEqual({
      kind: 'powershell',
      version: '5.1'
    })
    expect(
      refreshed.mcpServers.find((server) => server.name === 'open_science_notebook')
    ).toMatchObject({
      env: expect.arrayContaining([
        {
          name: 'OPEN_SCIENCE_NOTEBOOK_SHELL_RUNTIME',
          value: '{"kind":"powershell","version":"5.1"}'
        }
      ])
    })
  })

  it('pins explicit and resumed WSL setup Sessions to PowerShell with setup tools only', async () => {
    const boundSessionIds = new Set<string>()
    const bind = vi.fn(async (_token: string, sessionId: string) => {
      boundSessionIds.add(sessionId)
    })
    const setupSessions = {
      authorizeToken: vi.fn((token: unknown) => token === 'local-setup-token'),
      bind,
      isBound: vi.fn(async (sessionId: string) => boundSessionIds.has(sessionId)),
      forget: vi.fn(async (sessionId: string) => {
        boundSessionIds.delete(sessionId)
      })
    }
    const makeOwner = (): AcpSessionCapabilityOwner =>
      createOwner({
        artifacts: undefined,
        skillImport: undefined,
        wslSetupSessions: setupSessions,
        notebook: {
          projectId: 'project',
          mcpEntryPath: '/app/main.js',
          getShellRuntimeBinding: () => ({
            kind: 'wsl2-bash',
            profileId: 'global-profile',
            distro: 'Ubuntu',
            user: 'researcher'
          }),
          getRpcConnection: async () => ({
            endpoint: 'http://127.0.0.1:1',
            token: 'notebook'
          })
        }
      })
    const request = {
      framework: opencodeFramework,
      nativeMcpEnabled: true,
      bridgeMcpAliasesEnabled: false,
      policy: CURRENT_PRIMARY_SESSION_CAPABILITY_POLICY,
      sessionCwd: '/workspace',
      projectId: 'project'
    }

    const owner = makeOwner()
    const ordinary = await owner.provision(request)
    const ordinaryNotebook = ordinary.mcpServers.find(
      (server) => server.name === 'open_science_notebook'
    )
    expect(
      ordinaryNotebook && 'env' in ordinaryNotebook ? ordinaryNotebook.env : []
    ).not.toContainEqual({ name: 'OPEN_SCIENCE_WSL_SETUP_TOOLS', value: '1' })
    ordinary.release({ ownsStableIdentity: true })

    const setup = await owner.provision({ ...request, setupSessionToken: 'local-setup-token' })
    const setupNotebook = setup.mcpServers.find((server) => server.name === 'open_science_notebook')
    expect(setupNotebook && 'env' in setupNotebook ? setupNotebook.env : []).toEqual(
      expect.arrayContaining([
        { name: 'OPEN_SCIENCE_WSL_SETUP_TOOLS', value: '1' },
        {
          name: 'OPEN_SCIENCE_NOTEBOOK_SHELL_RUNTIME',
          value: '{"kind":"powershell","version":"5.1"}'
        }
      ])
    )
    await setup.prepareCommit?.('setup-session')
    setup.commit('setup-session')
    expect(bind).toHaveBeenCalledWith('local-setup-token', 'setup-session')
    expect(owner.shellRuntimeBindingFor('setup-session')).toEqual({
      kind: 'powershell',
      version: '5.1'
    })

    const resumedOwner = makeOwner()
    const resumed = await resumedOwner.provision({
      ...request,
      stableAppSessionId: 'setup-session'
    })
    const resumedNotebook = resumed.mcpServers.find(
      (server) => server.name === 'open_science_notebook'
    )
    expect(resumedNotebook && 'env' in resumedNotebook ? resumedNotebook.env : []).toEqual(
      expect.arrayContaining([
        { name: 'OPEN_SCIENCE_WSL_SETUP_TOOLS', value: '1' },
        {
          name: 'OPEN_SCIENCE_NOTEBOOK_SHELL_RUNTIME',
          value: '{"kind":"powershell","version":"5.1"}'
        }
      ])
    )
  })

  it('rejects an invalid setup Session token before allocating capabilities', async () => {
    const owner = createOwner({
      wslSetupSessions: {
        authorizeToken: () => false,
        bind: vi.fn(),
        isBound: vi.fn(async () => false)
      }
    })

    await expect(
      owner.provision({
        framework: opencodeFramework,
        nativeMcpEnabled: true,
        bridgeMcpAliasesEnabled: false,
        policy: CURRENT_PRIMARY_SESSION_CAPABILITY_POLICY,
        sessionCwd: '/workspace',
        projectId: 'project',
        setupSessionToken: 'expired-token'
      })
    ).rejects.toThrow('WSL_SETUP_SESSION_TOKEN_INVALID')
  })

  it('releases acquired local RPC leases when a later provision step fails', async () => {
    const notebookRelease = vi.fn()
    const releaseSessionCapabilities = vi.fn()
    const owner = createOwner({
      notebook: {
        projectId: 'project',
        mcpEntryPath: '/app/main.js',
        getRpcConnection: async () => ({
          endpoint: 'http://127.0.0.1:1',
          token: 'notebook',
          release: notebookRelease
        }),
        releaseSessionCapabilities
      },
      skillImport: {
        mcpEntryPath: '/app/main.js',
        getRpcConnection: async () => {
          throw new Error('Skill import RPC unavailable')
        }
      }
    })

    await expect(
      owner.provision({
        stableAppSessionId: 'session-1',
        framework: opencodeFramework,
        nativeMcpEnabled: true,
        bridgeMcpAliasesEnabled: false,
        policy: CURRENT_PRIMARY_SESSION_CAPABILITY_POLICY,
        sessionCwd: '/workspace',
        projectId: 'project'
      })
    ).rejects.toThrow('Skill import RPC unavailable')
    expect(notebookRelease).toHaveBeenCalledOnce()
    expect(releaseSessionCapabilities).toHaveBeenCalledWith('session-1', ['notebook'])
  })

  it('unregisters partial HTTP routes when provision building fails', async () => {
    const unregister = vi.fn()
    const host = {
      ensureStarted: vi.fn(async () => ({ endpoint: 'http://127.0.0.1:3', token: 'host' })),
      registerArtifact: vi.fn(),
      registerNotebook: vi.fn(),
      registerSkillImport: vi.fn(),
      urlFor: vi.fn((kind: string, routingId: string) => `http://127.0.0.1:3/${kind}/${routingId}`),
      unregister,
      clear: vi.fn(),
      close: vi.fn()
    } as unknown as AgentMcpHttpHost
    const owner = createOwner({
      mcpHttpHost: host,
      skillImport: {
        mcpEntryPath: '/app/main.js',
        getRpcConnection: async () => {
          throw new Error('Skill import RPC unavailable')
        }
      }
    })

    await expect(
      owner.provision({
        stableAppSessionId: 'session-1',
        framework: { ...opencodeFramework, acceptsStdioMcp: false },
        nativeMcpEnabled: true,
        bridgeMcpAliasesEnabled: false,
        policy: CURRENT_PRIMARY_SESSION_CAPABILITY_POLICY,
        sessionCwd: '/workspace',
        projectId: 'project'
      })
    ).rejects.toThrow('Skill import RPC unavailable')

    expect(unregister).toHaveBeenCalledOnce()
    expect(unregister).toHaveBeenCalledWith('session-1')
  })

  it.each(['tcp', 'pipe'] as const)(
    'keeps the published MCP URL and %s RPC credential after listener loss',
    async (transport) => {
      const host = new AgentMcpHttpHost()
      const request = vi.fn().mockResolvedValue({ status: 'cancelled', skills: [] })
      const rpc = new NotebookLocalRpcServer({} as never, { transport, skillImporter: { request } })
      try {
        const { token } = await host.ensureStarted()
        const connection = await rpc.issueSkillImportConnection('session')
        host.registerSkillImport('session', { ...connection, sessionId: 'session' })
        const url = host.urlFor('skill-import', 'session')
        // Drop only the sockets. The existing client receives no refreshed URL or token.
        await Promise.all(
          [host['listener']!.server, rpc['server']!].map(async (server) => {
            const listening = once(server, 'listening')
            server.close()
            await listening
          })
        )
        const response = await fetch(url, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${token}`,
            'content-type': 'application/json',
            accept: 'application/json, text/event-stream'
          },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/call',
            params: {
              name: 'request_skill_import',
              arguments: { github_url: 'https://github.com/acme/skills/tree/main/demo' }
            }
          })
        })
        expect((await response.json()).result.isError).not.toBe(true)
        expect(request).toHaveBeenCalledExactlyOnceWith({
          sessionId: 'session',
          githubUrl: 'https://github.com/acme/skills/tree/main/demo'
        })
      } finally {
        await host.close()
        await rpc.close()
      }
    }
  )

  it.each(['before registration', 'after registration'] as const)(
    'preserves committed tools and respects RPC revocation when a replacement fails %s',
    async (stage) => {
      const host = new AgentMcpHttpHost()
      const requestImport = vi.fn().mockResolvedValue({ status: 'cancelled', skills: [] })
      const rpc = new NotebookLocalRpcServer({ execute: vi.fn() } as never, {
        transport: 'tcp',
        skillImporter: { request: requestImport }
      })
      const connections: NotebookRpcConnection[] = []
      const skillConnections: NotebookRpcConnection[] = []
      const owner = createOwner({
        mcpHttpHost: host,
        notebook: {
          projectId: 'project',
          mcpEntryPath: '/app/main.js',
          getRpcConnection: async ({ sessionId, projectId, executionIntent }) => {
            const connection = await rpc.issueSessionConnection(
              sessionId,
              projectId,
              'root-frame-session',
              false,
              executionIntent
            )
            connections.push(connection)
            return connection
          },
          releaseSessionCapabilities: (id, tokens) =>
            rpc.releaseSessionCapabilitiesIfOwned(id, tokens)
        },
        skillImport: {
          mcpEntryPath: '/app/main.js',
          getRpcConnection: async ({ sessionId }) => {
            const connection = await rpc.issueSkillImportConnection(sessionId, {
              replaceExisting: false
            })
            skillConnections.push(connection)
            return connection
          }
        }
      })
      const provision = (): Promise<SessionCapabilityProvision> =>
        owner.provision({
          stableAppSessionId: 'session',
          framework: codexFramework,
          nativeMcpEnabled: true,
          bridgeMcpAliasesEnabled: false,
          policy: CURRENT_PRIMARY_SESSION_CAPABILITY_POLICY,
          sessionCwd: '/workspace',
          projectId: 'project'
        })
      const { token } = await host.ensureStarted()
      const post = (url: string, method = 'tools/list', params = {}): Promise<Response> =>
        fetch(url, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${token}`,
            'content-type': 'application/json',
            accept: 'application/json, text/event-stream'
          },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params })
        })
      const checkCredential = (connection: NotebookRpcConnection): Promise<Response> =>
        fetch(connection.endpoint, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${connection.token}`,
            'content-type': 'application/json'
          },
          body: JSON.stringify({ method: 'capabilitiesCall', params: {} })
        })
      try {
        const committed = await provision()
        committed.commit('session')
        const artifact = host.urlFor('artifact', 'session')
        const notebook = host.urlFor('notebook', 'session')
        const skill = host.urlFor('skill-import', 'session')
        if (stage === 'before registration') {
          vi.spyOn(host, 'ensureStarted').mockRejectedValueOnce(new Error('startup failure'))
          await expect(provision()).rejects.toThrow('startup failure')
        } else {
          const replacement = await provision()
          const provisionalUrl = host.urlFor('notebook', 'session')
          await replacement.release({ ownsStableIdentity: true })
          expect((await post(provisionalUrl)).status).toBe(404)
        }
        expect((await post(artifact)).status).toBe(200)
        expect((await post(notebook)).status).toBe(stage === 'before registration' ? 200 : 404)
        const requestSkill = (): Promise<Response> =>
          post(skill, 'tools/call', {
            name: 'request_skill_import',
            arguments: { github_url: 'https://github.com/acme/skills/tree/main/demo' }
          })
        const skillResult = await requestSkill()
        expect((await skillResult.json()).result.isError).not.toBe(true)
        expect(requestImport).toHaveBeenCalledExactlyOnceWith({
          sessionId: 'session',
          githubUrl: 'https://github.com/acme/skills/tree/main/demo'
        })
        if (stage === 'after registration') {
          expect((await checkCredential(skillConnections[1])).status).toBe(401)
          expect((await checkCredential(connections[0])).status).toBe(401)
          expect((await checkCredential(connections[1])).status).toBe(401)
          const refresh = await owner.prepareNotebookConnectionRefresh({
            appSessionId: 'session',
            projectId: 'project',
            cwd: '/workspace',
            executionIntent: new NotebookExecutionIntent({
              sessionId: 'session',
              projectId: 'project'
            })
          })
          expect(refresh.providerRefreshRequired).toBe(true)
          refresh.commit()
          expect((await checkCredential(connections[2])).status).toBe(200)
          expect((await post(host.urlFor('notebook', 'session'))).status).toBe(200)
          expect((await post(notebook)).status).toBe(404)

          const successor = await provision()
          successor.commit('session')
          expect((await checkCredential(skillConnections[0])).status).toBe(401)
          expect((await (await requestSkill()).json()).result.isError).not.toBe(true)
          expect(requestImport).toHaveBeenCalledTimes(2)
        }
      } finally {
        owner.revokeSession('session')
        await host.close()
        await rpc.close()
      }
    }
  )

  it('retains provisional cleanup ownership through disposal', async () => {
    let resolveConnection!: (connection: { endpoint: string; token: string }) => void
    const connection = new Promise<{ endpoint: string; token: string }>((resolve) => {
      resolveConnection = resolve
    })
    const getRpcConnection = vi.fn(() => connection)
    const unregister = vi.fn()
    const clear = vi.fn()
    const registerNotebook = vi.fn()
    const host = {
      ensureStarted: vi.fn(async () => ({ endpoint: 'http://127.0.0.1:3', token: 'host' })),
      registerNotebook,
      urlFor: vi.fn((kind: string, routingId: string) => `http://127.0.0.1:3/${kind}/${routingId}`),
      unregister,
      clear,
      close: vi.fn()
    } as unknown as AgentMcpHttpHost
    const owner = createOwner({
      artifacts: undefined,
      skillImport: undefined,
      mcpHttpHost: host,
      notebook: {
        projectId: 'project',
        mcpEntryPath: '/app/main.js',
        getRpcConnection
      }
    })
    const provisionPromise = owner.provision({
      stableAppSessionId: 'session-1',
      framework: { ...opencodeFramework, acceptsStdioMcp: false },
      nativeMcpEnabled: true,
      bridgeMcpAliasesEnabled: false,
      policy: CURRENT_PRIMARY_SESSION_CAPABILITY_POLICY,
      sessionCwd: '/workspace',
      projectId: 'project'
    })
    await vi.waitFor(() => expect(getRpcConnection).toHaveBeenCalledOnce())

    owner.dispose()
    owner.clearHttpRoutes()
    resolveConnection({ endpoint: 'http://127.0.0.1:1', token: 'notebook' })
    const provision = await provisionPromise
    provision.release({ ownsStableIdentity: true })

    expect(clear).toHaveBeenCalledOnce()
    expect(registerNotebook).not.toHaveBeenCalled()
    expect(unregister).toHaveBeenCalledOnce()
    expect(unregister).toHaveBeenCalledWith('session-1')
  })

  it('prevents a stale HTTP provision from overwriting its same-ID successor', async () => {
    let resolveFirstConnection!: (connection: { endpoint: string; token: string }) => void
    const firstConnection = new Promise<{ endpoint: string; token: string }>((resolve) => {
      resolveFirstConnection = resolve
    })
    let connectionIndex = 0
    const getRpcConnection = vi.fn(() => {
      connectionIndex += 1
      return connectionIndex === 1
        ? firstConnection
        : Promise.resolve({ endpoint: 'http://127.0.0.1:2', token: 'successor' })
    })
    const registerNotebook = vi.fn()
    const unregister = vi.fn()
    const host = {
      ensureStarted: vi.fn(async () => ({ endpoint: 'http://127.0.0.1:3', token: 'host' })),
      registerNotebook,
      urlFor: vi.fn((kind: string, routingId: string) => `http://127.0.0.1:3/${kind}/${routingId}`),
      unregister,
      clear: vi.fn(),
      close: vi.fn()
    } as unknown as AgentMcpHttpHost
    const owner = createOwner({
      artifacts: undefined,
      skillImport: undefined,
      mcpHttpHost: host,
      notebook: {
        projectId: 'project',
        mcpEntryPath: '/app/main.js',
        getRpcConnection
      }
    })
    const input = {
      stableAppSessionId: 'session-1',
      framework: { ...opencodeFramework, acceptsStdioMcp: false },
      nativeMcpEnabled: true,
      bridgeMcpAliasesEnabled: false,
      policy: CURRENT_PRIMARY_SESSION_CAPABILITY_POLICY,
      sessionCwd: '/workspace',
      projectId: 'project'
    }
    const staleProvisionPromise = owner.provision(input)
    await vi.waitFor(() => expect(getRpcConnection).toHaveBeenCalledOnce())
    owner.dispose()
    owner.clearHttpRoutes()

    const successor = await owner.provision(input)
    successor.commit('session-1')
    resolveFirstConnection({ endpoint: 'http://127.0.0.1:1', token: 'stale' })
    const stale = await staleProvisionPromise
    stale.release({ ownsStableIdentity: true })

    expect(registerNotebook).toHaveBeenCalledOnce()
    expect(registerNotebook).toHaveBeenCalledWith(
      'session-1',
      expect.objectContaining({ token: 'successor' })
    )
    expect(unregister).not.toHaveBeenCalled()
  })

  it('rejects a provision commit from before owner disposal', async () => {
    const owner = createOwner({ artifacts: undefined, skillImport: undefined })
    const provision = await owner.provision({
      stableAppSessionId: 'session-1',
      framework: opencodeFramework,
      nativeMcpEnabled: true,
      bridgeMcpAliasesEnabled: false,
      policy: CURRENT_PRIMARY_SESSION_CAPABILITY_POLICY,
      sessionCwd: '/workspace',
      projectId: 'project'
    })

    owner.dispose()

    expect(() => provision.commit('session-1')).toThrow('provision was superseded')
    expect(owner.mcpServerNamesFor('session-1')).toEqual([])
  })

  it('performs only the first terminal provision action', async () => {
    const release = vi.fn()
    const registerSessionAlias = vi.fn()
    const releaseSessionCapabilities = vi.fn()
    const owner = createOwner({
      artifacts: undefined,
      skillImport: undefined,
      notebook: {
        projectId: 'project',
        mcpEntryPath: '/app/main.js',
        getRpcConnection: async () => ({
          endpoint: 'http://127.0.0.1:1',
          token: 'notebook',
          release
        }),
        registerSessionAlias,
        releaseSessionCapabilities
      }
    })
    const provision = await owner.provision({
      stableAppSessionId: 'provider-session',
      framework: opencodeFramework,
      nativeMcpEnabled: true,
      bridgeMcpAliasesEnabled: false,
      policy: CURRENT_PRIMARY_SESSION_CAPABILITY_POLICY,
      sessionCwd: '/workspace',
      projectId: 'project'
    })

    provision.release({ ownsStableIdentity: true })
    provision.release({ ownsStableIdentity: true })
    provision.commit('app-session')

    expect(release).toHaveBeenCalledOnce()
    expect(releaseSessionCapabilities).toHaveBeenCalledOnce()
    expect(releaseSessionCapabilities).toHaveBeenCalledWith('provider-session', ['notebook'])
    expect(registerSessionAlias).not.toHaveBeenCalled()
    expect(owner.mcpServerNamesFor('app-session')).toEqual([])
  })

  it('does not broadly revoke stable capability state from a superseded provision', async () => {
    const firstRelease = vi.fn()
    const secondRelease = vi.fn()
    const releaseSessionCapabilities = vi.fn()
    let provisionIndex = 0
    const owner = createOwner({
      artifacts: undefined,
      skillImport: undefined,
      notebook: {
        projectId: 'project',
        mcpEntryPath: '/app/main.js',
        getRpcConnection: async () => ({
          endpoint: 'http://127.0.0.1:1',
          token: 'notebook',
          release: [firstRelease, secondRelease][provisionIndex++]
        }),
        releaseSessionCapabilities
      }
    })
    const input = {
      stableAppSessionId: 'session-1',
      framework: opencodeFramework,
      nativeMcpEnabled: true,
      bridgeMcpAliasesEnabled: false,
      policy: CURRENT_PRIMARY_SESSION_CAPABILITY_POLICY,
      sessionCwd: '/workspace',
      projectId: 'project'
    }
    const first = await owner.provision(input)
    const second = await owner.provision(input)

    first.release({ ownsStableIdentity: true })

    expect(firstRelease).toHaveBeenCalledOnce()
    expect(releaseSessionCapabilities).not.toHaveBeenCalled()

    second.commit('session-1')
    owner.revokeSession('session-1')
    expect(secondRelease).toHaveBeenCalledOnce()
    expect(releaseSessionCapabilities).toHaveBeenCalledOnce()
  })

  it('rejects commit from a superseded stable-identity provision', async () => {
    const firstRelease = vi.fn()
    const secondRelease = vi.fn()
    const releaseSessionCapabilities = vi.fn()
    let provisionIndex = 0
    const owner = createOwner({
      artifacts: undefined,
      skillImport: undefined,
      notebook: {
        projectId: 'project',
        mcpEntryPath: '/app/main.js',
        getRpcConnection: async () => ({
          endpoint: 'http://127.0.0.1:1',
          token: 'notebook',
          release: [firstRelease, secondRelease][provisionIndex++]
        }),
        releaseSessionCapabilities
      }
    })
    const input = {
      stableAppSessionId: 'session-1',
      framework: opencodeFramework,
      nativeMcpEnabled: true,
      bridgeMcpAliasesEnabled: false,
      policy: CURRENT_PRIMARY_SESSION_CAPABILITY_POLICY,
      sessionCwd: '/workspace',
      projectId: 'project'
    }
    const first = await owner.provision(input)
    const second = await owner.provision(input)

    expect(() => first.commit('stale-session')).toThrow('provision was superseded')
    expect(firstRelease).toHaveBeenCalledOnce()
    expect(releaseSessionCapabilities).not.toHaveBeenCalled()
    expect(owner.mcpServerNamesFor('stale-session')).toEqual([])

    second.commit('session-1')
    owner.revokeSession('session-1')
    expect(secondRelease).toHaveBeenCalledOnce()
    expect(releaseSessionCapabilities).toHaveBeenCalledOnce()
  })

  it('derives the exact current primary set while reviewer and unknown capabilities fail closed', async () => {
    const owner = createOwner()
    const primary = await owner.provision({
      stableAppSessionId: 'session-1',
      framework: opencodeFramework,
      nativeMcpEnabled: true,
      bridgeMcpAliasesEnabled: false,
      policy: CURRENT_PRIMARY_SESSION_CAPABILITY_POLICY,
      sessionCwd: '/workspace',
      projectId: 'project'
    })
    const reviewer = await owner.provision({
      stableAppSessionId: 'reviewer-session',
      framework: opencodeFramework,
      nativeMcpEnabled: true,
      bridgeMcpAliasesEnabled: false,
      policy: REVIEWER_SESSION_CAPABILITY_POLICY,
      sessionCwd: '/workspace',
      projectId: 'project'
    })

    expect(primary.descriptor.capabilities).toEqual([
      'artifacts',
      'notebook',
      'skill-import',
      'host-agents',
      'host-skills',
      'host-frames',
      'host-sessions',
      'host-llm'
    ])
    expect(primary.descriptor.modelFacingMcpServerNames).toEqual([
      'open_science_artifacts',
      'open_science_notebook',
      'open_science_skills'
    ])
    expect(primary.descriptor.canonicalMcpServerNames).toEqual([
      'open-science-artifacts',
      'open-science-notebook',
      'open-science-skills'
    ])
    expect(primary.descriptor.controlRpcMethods).toEqual([
      'capabilitiesCall',
      'lineageCall',
      'mcpCall',
      'computeCall',
      'agentsCall',
      'skillsCall',
      'framesCall',
      'sessionsCall',
      'currentModelCall',
      'listModelsCall',
      'llmCall',
      'viewImageCall',
      'readPdfPageCall'
    ])
    expect(reviewer.mcpServers).toEqual([])
    expect(reviewer.descriptor.capabilities).toEqual([])
    expect(policyAllowsSessionCapability(REVIEWER_SESSION_CAPABILITY_POLICY, 'notebook')).toBe(
      false
    )
    expect(
      policyAllowsSessionCapability(CURRENT_PRIMARY_SESSION_CAPABILITY_POLICY, 'future-delegation')
    ).toBe(false)
  })

  it.each([
    [
      'claude-code',
      claudeCodeFramework,
      true,
      false,
      'open-science-artifacts',
      'open-science-notebook'
    ],
    ['opencode', opencodeFramework, true, false, 'open_science_artifacts', 'open_science_notebook'],
    [
      'codex-response',
      codexFramework,
      true,
      false,
      'open-science-artifacts',
      'open-science-notebook'
    ],
    ['codex-bridge', codexFramework, false, true, 'open-science-artifacts', 'open-science-notebook']
  ] as const)(
    'publishes the bounded Artifact/Notebook control plane through the %s primary descriptor',
    async (
      _route,
      framework,
      nativeMcpEnabled,
      bridgeMcpAliasesEnabled,
      artifactServerName,
      notebookServerName
    ) => {
      const owner = createOwner()
      const built = await owner.provision({
        stableAppSessionId: 'session-1',
        framework,
        nativeMcpEnabled,
        bridgeMcpAliasesEnabled,
        policy: CURRENT_PRIMARY_SESSION_CAPABILITY_POLICY,
        sessionCwd: '/workspace',
        projectId: 'project',
        memoryEnabled: false
      })

      expect(built.descriptor.controlRpcMethods).toEqual(
        expect.arrayContaining([
          'capabilitiesCall',
          'lineageCall',
          'skillsCall',
          'framesCall',
          'sessionsCall',
          'currentModelCall',
          'listModelsCall',
          'llmCall'
        ])
      )
      expect(built.descriptor.capabilities).toEqual(
        expect.arrayContaining([
          'notebook',
          'host-skills',
          'host-frames',
          'host-sessions',
          'host-llm'
        ])
      )
      expect(built.descriptor.transport).toBe('stdio')
      expect(built.descriptor.modelFacingMcpServerNames).toContain(artifactServerName)
      expect(built.descriptor.modelFacingMcpServerNames).toContain(notebookServerName)
      const notebook = built.mcpServers.find((server) => server.name === notebookServerName)
      expect(notebook && 'env' in notebook ? notebook.env : []).toContainEqual({
        name: 'OPEN_SCIENCE_NOTEBOOK_MEMORY_TOOLS',
        value: '1'
      })
    }
  )

  it('returns an immutable, credential-free descriptor', async () => {
    const owner = createOwner()
    const built = await owner.provision({
      stableAppSessionId: 'session-1',
      framework: opencodeFramework,
      nativeMcpEnabled: true,
      bridgeMcpAliasesEnabled: false,
      policy: CURRENT_PRIMARY_SESSION_CAPABILITY_POLICY,
      sessionCwd: '/workspace',
      projectId: 'project'
    })

    expect(Object.isFrozen(built.descriptor)).toBe(true)
    expect(Object.isFrozen(built.descriptor.capabilities)).toBe(true)
    expect(JSON.stringify(built.descriptor)).not.toMatch(
      /notebook-token|skill-token|127\.0\.0\.1|workspace|\/data/
    )
  })

  it('publishes replacement ownership before releasing the prior lease and revokes once', async () => {
    const firstRelease = vi.fn()
    const secondRelease = vi.fn()
    const firstSkillImportRelease = vi.fn()
    const secondSkillImportRelease = vi.fn()
    const releaseSessionCapabilities = vi.fn()
    let notebookProvision = 0
    let skillImportProvision = 0
    const owner = createOwner({
      notebook: {
        projectId: 'project',
        mcpEntryPath: '/app/main.js',
        getRpcConnection: async () => ({
          endpoint: 'http://127.0.0.1:1',
          token: 'notebook',
          release: [firstRelease, secondRelease][notebookProvision++]
        }),
        releaseSessionCapabilities
      },
      skillImport: {
        mcpEntryPath: '/app/main.js',
        getRpcConnection: async () => ({
          endpoint: 'http://127.0.0.1:2',
          token: 'skill',
          release: [firstSkillImportRelease, secondSkillImportRelease][skillImportProvision++]
        })
      }
    })
    const first = await owner.provision({
      stableAppSessionId: 'session-1',
      framework: opencodeFramework,
      nativeMcpEnabled: true,
      bridgeMcpAliasesEnabled: false,
      policy: CURRENT_PRIMARY_SESSION_CAPABILITY_POLICY,
      sessionCwd: '/workspace',
      projectId: 'project'
    })
    first.commit('session-1')
    const second = await owner.provision({
      stableAppSessionId: 'session-1',
      framework: opencodeFramework,
      nativeMcpEnabled: true,
      bridgeMcpAliasesEnabled: false,
      policy: CURRENT_PRIMARY_SESSION_CAPABILITY_POLICY,
      sessionCwd: '/workspace',
      projectId: 'project'
    })

    second.commit('session-1')

    expect(firstRelease).toHaveBeenCalledOnce()
    expect(firstSkillImportRelease).toHaveBeenCalledOnce()
    expect(secondRelease).not.toHaveBeenCalled()
    expect(secondSkillImportRelease).not.toHaveBeenCalled()

    owner.revokeSession('session-1')
    owner.revokeSession('session-1')

    expect(secondRelease).toHaveBeenCalledOnce()
    expect(secondSkillImportRelease).toHaveBeenCalledOnce()
    expect(releaseSessionCapabilities).toHaveBeenCalledOnce()
  })

  it('unregisters the previous provider key when replacing a bridge MCP session', async () => {
    const registerBridgeMcpSession = vi.fn()
    const unregisterBridgeMcpSession = vi.fn()
    const owner = createOwner({ registerBridgeMcpSession, unregisterBridgeMcpSession })
    const input = {
      stableAppSessionId: 'session-1',
      framework: codexFramework,
      nativeMcpEnabled: false,
      bridgeMcpAliasesEnabled: true,
      policy: CURRENT_PRIMARY_SESSION_CAPABILITY_POLICY,
      sessionCwd: '/workspace',
      projectId: 'project'
    } as const
    const first = await owner.provision(input)
    first.registerBridgeMcpSession?.('session-1', 'provider-session-1')
    const second = await owner.provision(input)

    second.registerBridgeMcpSession?.('session-1', 'provider-session-2')

    expect(unregisterBridgeMcpSession).toHaveBeenCalledWith('provider-session-1')
    expect(registerBridgeMcpSession).toHaveBeenNthCalledWith(
      2,
      'provider-session-2',
      expect.any(Array),
      expect.arrayContaining(['mcp__open_science_skills']),
      { projectId: 'project', sessionId: 'session-1' }
    )
  })

  it('claims the Skill Import namespace while advertising only mounted tools', async () => {
    const owner = createOwner()
    const primary = await owner.provision({
      stableAppSessionId: 'primary-session',
      framework: codexFramework,
      nativeMcpEnabled: false,
      bridgeMcpAliasesEnabled: true,
      policy: CURRENT_PRIMARY_SESSION_CAPABILITY_POLICY,
      sessionCwd: '/workspace',
      projectId: 'project'
    })
    const reviewer = await owner.provision({
      stableAppSessionId: 'reviewer-session',
      framework: codexFramework,
      nativeMcpEnabled: false,
      bridgeMcpAliasesEnabled: true,
      policy: REVIEWER_SESSION_CAPABILITY_POLICY,
      sessionCwd: '/workspace',
      projectId: 'project'
    })

    expect(primary.bridgeMcpTools).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          namespace: 'mcp__open_science_skills',
          name: 'request_skill_import'
        })
      ])
    )
    expect(primary.bridgeMcpNamespaces).toContain('mcp__open_science_skills')
    expect(reviewer.bridgeMcpTools).not.toEqual(
      expect.arrayContaining([expect.objectContaining({ namespace: 'mcp__open_science_skills' })])
    )
    expect(reviewer.bridgeMcpNamespaces).toContain('mcp__open_science_skills')
  })

  it('removes stale bridge-wide Skill Import tooling after the preference is disabled', async () => {
    let enabled = true
    const registerBridgeMcpSession = vi.fn()
    const owner = createOwner({
      registerBridgeMcpSession,
      skillImport: {
        mcpEntryPath: '/app/main.js',
        isEnabled: async () => enabled,
        getRpcConnection: async () => ({ endpoint: 'http://127.0.0.1:2', token: 'skill' })
      }
    })
    const request = {
      stableAppSessionId: 'session-1',
      framework: codexFramework,
      nativeMcpEnabled: false,
      bridgeMcpAliasesEnabled: true,
      policy: CURRENT_PRIMARY_SESSION_CAPABILITY_POLICY,
      sessionCwd: '/workspace',
      projectId: 'project'
    }
    const initial = await owner.provision(request)
    initial.commit('session-1')
    initial.registerBridgeMcpSession?.('session-1', 'provider-session-1')
    expect(initial.descriptor.capabilities).toContain('skill-import')
    expect(initial.bridgeMcpTools).toContainEqual(
      expect.objectContaining({ name: 'request_skill_import' })
    )

    enabled = false
    const replacement = await owner.provision(request)
    replacement.commit('session-1')
    replacement.registerBridgeMcpSession?.('session-1', 'provider-session-2')

    expect(replacement.descriptor.capabilities).not.toContain('skill-import')
    expect(replacement.bridgeMcpTools).not.toContainEqual(
      expect.objectContaining({ name: 'request_skill_import' })
    )
    // An empty catalog must still replace this namespace from the existing bridge target.
    expect(registerBridgeMcpSession).toHaveBeenLastCalledWith(
      'provider-session-2',
      replacement.bridgeMcpTools,
      expect.arrayContaining(['mcp__open_science_skills']),
      { projectId: 'project', sessionId: 'session-1' }
    )
    owner.dispose()
  })

  it('keeps per-session route revocation separate from the HTTP host lifetime', async () => {
    const unregister = vi.fn()
    const close = vi.fn()
    const host = {
      ensureStarted: vi.fn(async () => ({ endpoint: 'http://127.0.0.1:3', token: 'host' })),
      registerArtifact: vi.fn(),
      registerNotebook: vi.fn(),
      registerSkillImport: vi.fn(),
      urlFor: vi.fn((kind: string, routingId: string) => `http://127.0.0.1:3/${kind}/${routingId}`),
      unregister,
      clear: vi.fn(),
      close
    } as unknown as AgentMcpHttpHost
    const owner = createOwner({ mcpHttpHost: host })
    const provision = await owner.provision({
      stableAppSessionId: 'session-1',
      framework: { ...opencodeFramework, acceptsStdioMcp: false },
      nativeMcpEnabled: true,
      bridgeMcpAliasesEnabled: false,
      policy: CURRENT_PRIMARY_SESSION_CAPABILITY_POLICY,
      sessionCwd: '/workspace',
      projectId: 'project'
    })
    provision.commit('session-1')

    owner.revokeSession('session-1')

    expect(unregister).toHaveBeenCalledTimes(3)
    expect(close).not.toHaveBeenCalled()
  })

  it('finishes bearer and owner cleanup when a committed HTTP route unregister throws', async () => {
    const notebookRelease = vi.fn()
    const releaseSessionCapabilities = vi.fn()
    const unregister = vi.fn(() => {
      throw new Error('route cleanup failed')
    })
    const host = {
      ensureStarted: vi.fn(async () => ({ endpoint: 'http://127.0.0.1:3', token: 'host' })),
      registerNotebook: vi.fn(),
      urlFor: vi.fn((kind: string, routingId: string) => `http://127.0.0.1:3/${kind}/${routingId}`),
      unregister,
      clear: vi.fn(),
      close: vi.fn()
    } as unknown as AgentMcpHttpHost
    const owner = createOwner({
      artifacts: undefined,
      skillImport: undefined,
      mcpHttpHost: host,
      notebook: {
        projectId: 'project',
        mcpEntryPath: '/app/main.js',
        getRpcConnection: async () => ({
          endpoint: 'http://127.0.0.1:1',
          token: 'notebook',
          release: notebookRelease
        }),
        releaseSessionCapabilities
      }
    })
    const provision = await owner.provision({
      stableAppSessionId: 'session-1',
      framework: { ...opencodeFramework, acceptsStdioMcp: false },
      nativeMcpEnabled: true,
      bridgeMcpAliasesEnabled: false,
      policy: CURRENT_PRIMARY_SESSION_CAPABILITY_POLICY,
      sessionCwd: '/workspace',
      projectId: 'project'
    })
    provision.commit('session-1')

    expect(() => owner.revokeSession('session-1')).not.toThrow()
    expect(unregister).toHaveBeenCalledOnce()
    expect(notebookRelease).toHaveBeenCalledOnce()
    expect(releaseSessionCapabilities).toHaveBeenCalledOnce()
    expect(owner.mcpServerNamesFor('session-1')).toEqual([])

    owner.revokeSession('session-1')
    expect(notebookRelease).toHaveBeenCalledOnce()
    expect(releaseSessionCapabilities).toHaveBeenCalledOnce()
  })
})
