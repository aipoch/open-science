import { taskRunTracing } from './task-run-tracing'
import type { ActiveSession, ClientConnection, McpServer } from '@agentclientprotocol/sdk'
import { resolve } from 'node:path'
import { describe, expect, it, vi } from 'vitest'

import type { SessionPermissionProfileState } from '../../shared/permission-profiles'
import type { ShellRuntimeAgentContract } from '../notebook/shell-runtime'
import { shellRuntimeAgentContract } from '../notebook/shell-runtime'
import {
  claudeCodeFramework,
  getAgentFramework,
  codexFramework,
  opencodeFramework,
  type AgentFramework
} from '../agent-framework'
import { SKILL_IMPORT_SYSTEM_PROMPT_APPEND } from '../skills/mcp-server'
import type { AcpBackendGenerationView } from './backend-generation-owner'
import { ContextUsageTracker, type SessionEstimateInput } from './context-usage-tracker'
import { AcpProviderSessionCreator } from './provider-session-creator'
import {
  CURRENT_PRIMARY_SESSION_CAPABILITY_POLICY,
  type SessionCapabilityName
} from './session-capability-owner'
import { AcpSessionRegistry } from './session-registry'

const permissionProfile: SessionPermissionProfileState = {
  selectedProfile: 'ask',
  effectiveProfile: 'ask',
  currentModeId: 'default',
  availableModeIds: ['default'],
  fullAccessAvailable: false
}

type CreatorHarness = {
  buildSession: ReturnType<typeof vi.fn>
  commit: ReturnType<typeof vi.fn>
  creator: AcpProviderSessionCreator
  order: string[]
  provision: ReturnType<typeof vi.fn>
  registry: AcpSessionRegistry
  release: ReturnType<typeof vi.fn>
  session: ActiveSession
  sessionSetupAppends: string[][]
}

const createHarness = (options: {
  configure?: () => Promise<{
    permissionProfile: SessionPermissionProfileState
    appliedModel: undefined
    configOptions: undefined
  }>
  traceReadiness?: () => Promise<{ ready: boolean }>
  registerSessionSpecialist?: () => void
  pushEvent?: () => void
  emitState?: () => void
  order?: string[]
  role?: 'primary' | 'side-chat' | 'restricted-inference'
  descriptorCapabilities?: SessionCapabilityName[]
  framework?: AgentFramework
  nativeMcpEnabled?: boolean
  bridgeMcpAliasesEnabled?: boolean
  backendId?: string
  projectAgentContext?: string
  projectAgentContextError?: Error
  specialistIdentity?: { append: string; prefix: string }
  capabilityMcpServers?: McpServer[]
  shellRuntimeAgentContract?: ShellRuntimeAgentContract
  prepareCommit?: (sessionId: string) => Promise<void>
  release?: () => void | Promise<void>
}): CreatorHarness => {
  const order = options.order ?? []
  const sessionSetupAppends: string[][] = []
  const session = {
    sessionId: 'provider-session',
    dispose: vi.fn()
  } as unknown as ActiveSession
  const buildSession = vi.fn(() => ({
    start: vi.fn(async () => {
      order.push('session/new')
      return session
    })
  }))
  const connection = {
    agent: {
      request: options.traceReadiness,
      buildSession
    }
  } as unknown as ClientConnection
  const registry = new AcpSessionRegistry()
  vi.spyOn(registry, 'publish').mockImplementation((...args) => {
    order.push('registry publish')
    return AcpSessionRegistry.prototype.publish.call(registry, ...args)
  })
  const baseFramework = options.framework ?? claudeCodeFramework
  const backend: AcpBackendGenerationView = {
    framework: {
      ...baseFramework,
      buildSessionSetup: (input) => {
        order.push('presentation preflight')
        sessionSetupAppends.push([...(input.systemPromptAppends ?? [])])
        return baseFramework.buildSessionSetup(input)
      }
    },
    backendId: options.backendId ?? baseFramework.id,
    session: { modelRequired: false },
    prompt: { systemPromptAppends: [] },
    context: { supportsImageInput: false },
    adapter: {
      nativeMcpEnabled: options.nativeMcpEnabled ?? true,
      bridgeMcpAliasesEnabled: options.bridgeMcpAliasesEnabled ?? false
    }
  }
  const commit = vi.fn(() => order.push('capability commit'))
  const release = vi.fn(options.release)
  const provision = vi.fn(async () => {
    order.push('capability provision')
    const mcpServers = options.capabilityMcpServers ?? []
    const descriptor = {
      role: options.role ?? 'primary',
      delegation: 'denied' as const,
      transport: 'none' as const,
      capabilities: options.descriptorCapabilities ?? [],
      canonicalMcpServerNames: [],
      modelFacingMcpServerNames: [],
      controlRpcMethods: []
    }
    return {
      mcpServers,
      descriptor,
      ...(options.shellRuntimeAgentContract
        ? { shellRuntimeAgentContract: options.shellRuntimeAgentContract }
        : {}),
      includeFrameworkMcpServers: (servers: readonly McpServer[]) => ({
        mcpServers: [...mcpServers, ...servers],
        descriptor: {
          ...descriptor,
          canonicalMcpServerNames: servers.map((server) => server.name),
          modelFacingMcpServerNames: servers.map((server) => server.name)
        }
      }),
      commit,
      ...(options.prepareCommit ? { prepareCommit: options.prepareCommit } : {}),
      release
    }
  })
  const creator = new AcpProviderSessionCreator({
    defaultCwd: '/default',
    defaultProjectId: 'default-project',
    currentCwd: () => '/current',
    ensureConnected: vi.fn(async () => {
      order.push('ensure connection')
      return connection
    }),
    assertCurrentConnection: vi.fn(),
    currentBackend: () => backend,
    registry,
    reserveIdentity: (sessionId, startupGeneration) => {
      order.push('identity reservation')
      return registry.reserve({
        sessionIds: [sessionId],
        startupGeneration,
        mayRenewAfterConnectionSetup: true,
        blockStartup: false
      })
    },
    capabilities: { provision },
    capabilityPolicy: {
      ...CURRENT_PRIMARY_SESSION_CAPABILITY_POLICY,
      role: options.role ?? 'primary'
    },
    resolveProjectAgentContext: options.projectAgentContextError
      ? vi.fn(async () => {
          throw options.projectAgentContextError
        })
      : options.projectAgentContext
        ? vi.fn(async () => options.projectAgentContext)
        : undefined,
    resolveSpecialistIdentity: options.specialistIdentity
      ? vi.fn(async () => options.specialistIdentity)
      : undefined,
    configurator: {
      configure:
        options.configure ??
        vi.fn(async () => {
          order.push('configure')
          return { permissionProfile, appliedModel: undefined, configOptions: undefined }
        })
    },
    registerSessionSpecialist: () => {
      order.push('notebook callback')
      options.registerSessionSpecialist?.()
    },
    updateCwd: () => order.push('cwd callback'),
    pushEvent: () => {
      order.push('event callback')
      options.pushEvent?.()
    },
    emitState: () => {
      order.push('state callback')
      options.emitState?.()
    },
    diagnosticContext: () => ({})
  })
  return {
    buildSession,
    commit,
    creator,
    order,
    provision,
    registry,
    release,
    session,
    sessionSetupAppends
  }
}

describe('AcpProviderSessionCreator', () => {
  it.each(['claude-code', 'open-science-agent'] as const)(
    'refuses unavailable tracing before creating a %s session',
    async (id) => {
      const traceReadiness = vi.fn(async () => ({ ready: false }))
      const harness = createHarness({ framework: getAgentFramework(id), traceReadiness })
      const traced = { projectId: 'project', [taskRunTracing]: true }
      await expect(harness.creator.create(traced)).rejects.toThrow(
        id === 'open-science-agent' ? 'OTLP_TRACES_ENDPOINT' : 'built-in Open-Science Agent'
      )
      expect(traceReadiness).toHaveBeenCalledTimes(id === 'open-science-agent' ? 1 : 0)
      expect(harness.provision).not.toHaveBeenCalled()
      expect(harness.buildSession).not.toHaveBeenCalled()
    }
  )

  it('counts the exact persistent instructions once per concurrent restricted Session', async () => {
    const { creator, buildSession } = createHarness({
      framework: getAgentFramework('open-science-agent'),
      role: 'restricted-inference'
    })
    const contextUsage = new ContextUsageTracker({ count: (text) => text.length })
    const estimateInput = (): SessionEstimateInput => ({
      frameworkId: 'open-science-agent',
      model: 'model-a',
      persistentSections: [{ sectionId: 'tools', category: 'mcp', text: 'tools' }]
    })
    buildSession.mockImplementation(({ cwd }) => ({
      start: async () => ({ sessionId: cwd, dispose: vi.fn() })
    }))
    const prompts = ['Classify.', 'Translate the following paragraph.']
    await Promise.all(
      prompts.map((instructions, i) =>
        creator.create({ cwd: resolve('task-' + i) }, undefined, undefined, {
          instructions,
          contextUsage,
          estimateInput
        })
      )
    )
    expect(buildSession).toHaveBeenCalledTimes(prompts.length)
    for (const [index, instructions] of prompts.entries()) {
      const cwd = resolve('task-' + index)
      expect(buildSession).toHaveBeenCalledWith(
        expect.objectContaining({
          cwd,
          _meta: expect.objectContaining({ 'open-science-agent/instructions': instructions })
        })
      )
      // Preflight and provider observations both initialize the same estimate again.
      contextUsage.beginSession(cwd, estimateInput())
      contextUsage.refreshUsage(cwd, 'preflight')
      expect(contextUsage.usage(cwd)?.used).toBe(instructions.length + 'tools'.length)
    }
  })

  it('leaves prompt-prefix instructions to normal turn accounting', async () => {
    const { creator } = createHarness({
      framework: opencodeFramework,
      role: 'restricted-inference'
    })
    const beginSession = vi.fn()
    await creator.create({}, undefined, undefined, {
      instructions: 'Translate.',
      contextUsage: { beginSession },
      estimateInput: () => ({ frameworkId: 'opencode' })
    })
    expect(beginSession).not.toHaveBeenCalled()
  })

  it.each(['primary', 'side-chat', 'restricted-inference'] as const)(
    'sets the built-in Agent session lifetime for %s',
    async (role) => {
      const harness = createHarness({ framework: getAgentFramework('open-science-agent'), role })
      const beginSession = vi.fn()
      await harness.creator.create({ projectId: 'project-a' }, undefined, undefined, {
        instructions: 'Only classify this input.',
        contextUsage: { beginSession },
        estimateInput: () => ({ frameworkId: 'open-science-agent' })
      })
      const metadata = vi.mocked(harness.buildSession).mock.lastCall?.[0]._meta
      if (role === 'restricted-inference') {
        expect(beginSession).toHaveBeenCalledExactlyOnceWith('provider-session', {
          frameworkId: 'open-science-agent',
          persistentSystemPrompt: ['Only classify this input.']
        })
        expect(metadata).toMatchObject({
          'open-science-agent/instructions': 'Only classify this input.',
          'open-science-agent/ephemeral-session': true,
          'open-science-agent/tool-less': true
        })
        expect(metadata).not.toHaveProperty('open-science-agent/owner')
      } else {
        expect(beginSession).not.toHaveBeenCalled()
        expect(metadata['open-science-agent/instructions']).not.toContain(
          'Only classify this input.'
        )
        expect(metadata).toHaveProperty('open-science-agent/owner', { projectId: 'project-a' })
        expect(metadata).not.toHaveProperty('open-science-agent/ephemeral-session')
      }
    }
  )

  it('merges framework-contributed MCP servers into session/new', async () => {
    const capabilityServer: McpServer = {
      type: 'http',
      name: 'open-science-notebook',
      url: 'http://127.0.0.1:4321/mcp',
      headers: []
    }
    const skillServer: McpServer = {
      name: 'skills',
      command: '/app/electron',
      args: ['/app/main.js', '--open-science-skill-runtime-mcp'],
      env: []
    }
    const harness = createHarness({
      order: [],
      capabilityMcpServers: [capabilityServer],
      framework: {
        ...claudeCodeFramework,
        buildSessionSetup: () => ({ mcpServers: [skillServer] })
      }
    })

    await harness.creator.create({ cwd: '/workspace', projectId: 'project-a' })

    expect(harness.buildSession).toHaveBeenCalledWith({
      cwd: resolve('/workspace'),
      mcpServers: [capabilityServer, skillServer]
    })
  })

  it('publishes the provider-returned id as the fresh application Session id', async () => {
    const harness = createHarness({ order: [] })

    const result = await harness.creator.create({ cwd: '/workspace', projectId: 'project-a' })

    expect(result).toEqual({
      sessionId: 'provider-session',
      providerSessionId: 'provider-session',
      cwd: resolve('/workspace'),
      frameworkId: 'claude-code',
      backendId: 'claude-code'
    })
    expect(harness.registry.lookup('provider-session')?.attachment?.session).toBe(harness.session)
    expect(harness.commit).toHaveBeenCalledWith('provider-session')
    expect(harness.order).toEqual([
      'ensure connection',
      'capability provision',
      'presentation preflight',
      'session/new',
      'identity reservation',
      'configure',
      'registry publish',
      'capability commit',
      'notebook callback',
      'cwd callback',
      'event callback',
      'state callback'
    ])
  })

  it('presents the captured WSL2 binding before the first provider turn', async () => {
    const harness = createHarness({
      descriptorCapabilities: ['notebook'],
      shellRuntimeAgentContract: shellRuntimeAgentContract({
        kind: 'wsl2-bash',
        profileId: 'private-profile',
        distro: 'Ubuntu-22.04',
        user: 'researcher'
      })
    })

    await harness.creator.create({ cwd: 'C:\\workspace', projectId: 'project-a' })

    const setupText = harness.sessionSetupAppends[0].join('\n')
    expect(setupText).toContain('Notebook `bash_execute` is bound to WSL2 Bash')
    expect(setupText).toContain('host and workspace path are Windows')
    expect(setupText).not.toMatch(/private-profile|Ubuntu-22\.04|researcher/)
  })

  it('routes the setup token only to the local capability owner', async () => {
    const harness = createHarness({})
    const token = 'local-setup-token-not-for-the-provider'

    const result = await harness.creator.create({ setupSessionToken: token })

    expect(harness.provision).toHaveBeenCalledWith(
      expect.objectContaining({ setupSessionToken: token })
    )
    expect(JSON.stringify(harness.buildSession.mock.calls)).not.toContain(token)
    expect(JSON.stringify(harness.sessionSetupAppends)).not.toContain(token)
    expect(JSON.stringify(result)).not.toContain(token)
    expect(
      JSON.stringify(harness.registry.lookup('provider-session')?.aggregate.snapshot())
    ).not.toContain(token)
  })

  it('waits for setup authority before publishing the Session', async () => {
    let finishPreparation!: () => void
    const prepareCommit = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finishPreparation = resolve
        })
    )
    const harness = createHarness({ prepareCommit })
    const creation = harness.creator.create({ setupSessionToken: 'local-token' })

    await vi.waitFor(() => expect(prepareCommit).toHaveBeenCalledWith('provider-session'))
    expect(harness.registry.lookup('provider-session')).toBeUndefined()
    expect(harness.commit).not.toHaveBeenCalled()
    finishPreparation()
    await creation
    expect(harness.registry.lookup('provider-session')?.attachment?.session).toBe(harness.session)
  })

  it('does not publish when setup authority cannot be persisted', async () => {
    const failure = new Error('Setup authority could not be persisted.')
    const harness = createHarness({ prepareCommit: vi.fn().mockRejectedValue(failure) })

    await expect(harness.creator.create({ setupSessionToken: 'local-token' })).rejects.toBe(failure)

    expect(harness.registry.lookup('provider-session')).toBeUndefined()
    expect(harness.session.dispose).toHaveBeenCalledOnce()
    expect(harness.commit).not.toHaveBeenCalled()
    expect(harness.release).toHaveBeenCalledWith({ ownsStableIdentity: true })
  })

  it('returns the original error while retaining identity until setup cleanup settles', async () => {
    const failure = new Error('Configuration failed after setup preparation.')
    let finishCleanup!: () => void
    const release = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finishCleanup = resolve
        })
    )
    const harness = createHarness({
      prepareCommit: vi.fn().mockResolvedValue(undefined),
      configure: vi.fn().mockRejectedValue(failure),
      release
    })
    let settled = false
    const creation = harness.creator.create({ setupSessionToken: 'local-token' }).catch((error) => {
      settled = true
      return error
    })

    await vi.waitFor(() => expect(release).toHaveBeenCalledOnce())
    expect(settled).toBe(true)
    expect(harness.registry.reserve({ sessionIds: ['provider-session'] }).collision).toBeDefined()
    expect(harness.registry.lookup('provider-session')).toBeUndefined()
    finishCleanup()
    expect(await creation).toBe(failure)
    await vi.waitFor(() => {
      const reserved = harness.registry.reserve({ sessionIds: ['provider-session'] })
      expect(reserved.collision).toBeUndefined()
      reserved.reservation?.release()
    })
  })

  it('releases provisional capabilities without publishing a retired generation', async () => {
    const harness = createHarness({})
    const superseded = new Error('superseded')
    await expect(
      harness.creator.create({}, () => {
        throw superseded
      })
    ).rejects.toBe(superseded)
    expect(harness.registry.publish).not.toHaveBeenCalled()
    expect(harness.release).toHaveBeenCalledWith({ ownsStableIdentity: true })
    expect(harness.session.dispose).toHaveBeenCalledOnce()
  })

  it('disposes the provisional Session and releases capabilities when configuration fails', async () => {
    const failure = new Error('configuration failed')
    const harness = createHarness({ configure: vi.fn().mockRejectedValue(failure) })

    await expect(harness.creator.create({ cwd: '/workspace' })).rejects.toBe(failure)

    expect(harness.session.dispose).toHaveBeenCalledOnce()
    expect(harness.release).toHaveBeenCalledWith({ ownsStableIdentity: true })
    expect(harness.registry.lookup('provider-session')).toBeUndefined()
    expect(harness.commit).not.toHaveBeenCalled()
  })

  it('does not roll back a published Session when observer callbacks fail', async () => {
    const harness = createHarness({
      registerSessionSpecialist: () => {
        throw new Error('notebook observer failed')
      },
      pushEvent: () => {
        throw new Error('event observer failed')
      },
      emitState: () => {
        throw new Error('state observer failed')
      }
    })

    await expect(harness.creator.create({ cwd: '/workspace' })).resolves.toMatchObject({
      sessionId: 'provider-session'
    })
    expect(harness.registry.lookup('provider-session')?.attachment?.session).toBe(harness.session)
    expect(harness.session.dispose).not.toHaveBeenCalled()
    expect(harness.release).not.toHaveBeenCalled()
  })

  it('leaves fresh Main context unconfirmed when capability commit fails', async () => {
    const failure = new Error('Capability commit failed.')
    const harness = createHarness({})
    harness.commit.mockImplementationOnce(() => {
      throw failure
    })

    await expect(harness.creator.create({ cwd: '/workspace' })).rejects.toBe(failure)

    expect(harness.registry.lookup('provider-session')?.aggregate.isFreshMainContext()).toBe(false)
    expect(harness.session.dispose).toHaveBeenCalledOnce()
  })

  it('builds prompt guidance from the effective provisioned capability descriptor', async () => {
    const harness = createHarness({ descriptorCapabilities: [] })
    const enabledHarness = createHarness({ descriptorCapabilities: ['skill-import'] })

    await harness.creator.create({ cwd: '/workspace' })
    await enabledHarness.creator.create({ cwd: '/workspace' })

    expect(harness.sessionSetupAppends.flat()).not.toContain(SKILL_IMPORT_SYSTEM_PROMPT_APPEND)
    expect(enabledHarness.sessionSetupAppends.flat()).toContain(SKILL_IMPORT_SYSTEM_PROMPT_APPEND)
  })

  it('appends Specialist identity after Project Agent Context', async () => {
    const harness = createHarness({
      projectAgentContext: 'Always cite DOIs.',
      specialistIdentity: {
        append: 'specialist identity append',
        prefix: 'specialist turn prefix'
      }
    })

    await harness.creator.create({ projectId: 'project-1', specialistId: 'specialist-1' })

    const appends = harness.sessionSetupAppends.at(-1) ?? []
    expect(appends.at(-2)).toContain('<open_science_project_agent_context>')
    expect(appends.at(-2)).toContain('Always cite DOIs.')
    expect(appends.at(-2)).toContain('</open_science_project_agent_context>')
    expect(appends.at(-1)).toBe('specialist identity append')
  })

  it.each([
    ['claude-code', claudeCodeFramework, true, false, 'claude-code'],
    ['opencode', opencodeFramework, true, false, 'opencode:provider-a'],
    ['codex-response', codexFramework, true, false, 'codex:provider-a'],
    ['codex-bridge', codexFramework, false, true, 'codex:provider-a']
  ] as const)(
    'delivers project Agent Context through the %s launcher boundary',
    async (route, framework, nativeMcpEnabled, bridgeMcpAliasesEnabled, backendId) => {
      const harness = createHarness({
        framework,
        nativeMcpEnabled,
        bridgeMcpAliasesEnabled,
        backendId,
        projectAgentContext: 'Always cite DOIs.'
      })

      await harness.creator.create({ projectId: 'project-1' })

      expect(harness.provision).toHaveBeenCalledWith(
        expect.objectContaining({
          framework: expect.objectContaining({ id: framework.id }),
          nativeMcpEnabled,
          bridgeMcpAliasesEnabled
        })
      )
      if (route === 'claude-code') {
        expect(JSON.stringify(harness.buildSession.mock.calls[0]?.[0]?._meta)).toContain(
          'Always cite DOIs.'
        )
      } else {
        expect(
          harness.registry.lookup('provider-session')?.aggregate.snapshot().sessionSetupPromptPrefix
        ).toContain('Always cite DOIs.')
      }
    }
  )

  it('creates the session without an Agent Context append when no resolver is configured', async () => {
    const harness = createHarness({})

    await harness.creator.create({ projectId: 'project-1' })

    expect(harness.sessionSetupAppends.length).toBeGreaterThan(0)
    expect(harness.sessionSetupAppends.flat()).not.toContain('Always cite DOIs.')
  })

  it('does not start a provider Session when Project Agent Context resolution fails', async () => {
    const failure = new Error('database is locked')
    const harness = createHarness({ projectAgentContextError: failure })

    await expect(harness.creator.create({ projectId: 'project-1' })).rejects.toBe(failure)

    expect(harness.provision).not.toHaveBeenCalled()
    expect(harness.buildSession).not.toHaveBeenCalled()
  })
})
