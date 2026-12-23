import { freshSessionAttachment } from './session-agent-target'
import { PreviousAgentContextUnavailableError } from './main-agent-process-ownership'
import * as acp from '@agentclientprotocol/sdk'
import type { ActiveSession, ClientConnection, McpServer } from '@agentclientprotocol/sdk'
import { resolve } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import type { AcpCreateSessionResponse, AcpResumeSessionRequest } from '../../shared/acp'
import type { SessionPermissionProfileState } from '../../shared/permission-profiles'
import type { EffectiveSpecialistSkills } from '@aipoch/specialists'
import {
  claudeCodeFramework,
  codexFramework,
  getAgentFramework,
  opencodeFramework
} from '../agent-framework'
import { createPiFramework } from '../agent-framework/pi'
import {
  shellRuntimeAgentContract,
  type ShellRuntimeAgentContract
} from '../notebook/shell-runtime'
import type { AcpBackendGenerationView } from './backend-generation-owner'
import {
  AcpProviderSessionResumer,
  type AcpSessionWriterTransfer
} from './provider-session-resumer'
import {
  CURRENT_PRIMARY_SESSION_CAPABILITY_POLICY,
  SIDE_CHAT_SESSION_CAPABILITY_POLICY,
  type SessionCapabilityName,
  type SessionCapabilityPolicy
} from './session-capability-owner'
import { AcpSessionRegistry } from './session-registry'

import { taskRunTracing } from './task-run-tracing'
import { HARNESS_TRACE_READINESS_METHOD } from '../harness-acp/config'

const diagnosticLogs = vi.hoisted(() => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }))
vi.mock('@aipoch/diagnostics/node', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@aipoch/diagnostics/node')>()),
  createLogger: () => ({
    debug: vi.fn(),
    info: diagnosticLogs.info,
    warn: diagnosticLogs.warn,
    error: diagnosticLogs.error
  })
}))

const permissionProfile: SessionPermissionProfileState = {
  selectedProfile: 'ask',
  effectiveProfile: 'ask',
  currentModeId: 'default',
  availableModeIds: ['default'],
  fullAccessAvailable: false
}

const backend: AcpBackendGenerationView = {
  framework: claudeCodeFramework,
  backendId: 'claude-code',
  session: { modelRequired: false },
  prompt: { systemPromptAppends: [] },
  context: { supportsImageInput: false },
  adapter: { nativeMcpEnabled: true, bridgeMcpAliasesEnabled: false }
}

const codexResponsesBackend: AcpBackendGenerationView = {
  ...backend,
  framework: codexFramework,
  backendId: 'codex:builtin-codex-subscription',
  modelRoute: 'codex-responses'
}

const codexBridgeBackend: AcpBackendGenerationView = {
  ...codexResponsesBackend,
  backendId: 'codex:bridge-provider',
  modelRoute: 'codex-bridge'
}

const codexResponsesCompatibilityBackend: AcpBackendGenerationView = {
  ...codexResponsesBackend,
  backendId: 'codex:responses-compatibility-provider',
  modelRoute: 'codex-responses-compatibility'
}

const opencodeBackend: AcpBackendGenerationView = {
  ...backend,
  framework: opencodeFramework,
  backendId: 'opencode:provider-a',
  modelRoute: 'opencode-openai'
}

type HarnessOptions = {
  assertResumeAllowed?: (frameworkId: string) => Promise<void>
  hasBridgeReasoningCheckpoint?: ConstructorParameters<
    typeof AcpProviderSessionResumer
  >[0]['hasBridgeReasoningCheckpoint']
  attached?: boolean
  isWslSetupSession?: () => Promise<boolean>
  attachError?: Error
  backendAfterFirstConfigure?: AcpBackendGenerationView
  capabilityPolicy?: SessionCapabilityPolicy
  configureError?: Error
  ensureConnected?: () => Promise<ClientConnection>
  foreignIdentityCollision?: (sessionIds: readonly string[]) => Error | undefined
  initialBackend?: AcpBackendGenerationView
  invalidatePendingOnTimeout?: boolean
  invalidateDuringResume?: boolean
  observerError?: Error
  projectAgentContext?: string
  projectAgentContextError?: Error
  providerSessionId?: string
  resumeError?: unknown
  specialistIdentity?:
    | { append: string; prefix: string }
    | ((
        specialistId: string,
        frameworkId: string
      ) =>
        | { append: string; prefix: string }
        | undefined
        | Promise<{ append: string; prefix: string } | undefined>)
    | null
  specialistSkills?: EffectiveSpecialistSkills
  supportsResume?: boolean
  supportsClose?: boolean
  capabilityMcpServers?: McpServer[]
  descriptorCapabilities?: SessionCapabilityName[]
  shellRuntimeAgentContract?: ShellRuntimeAgentContract
}

type ResumerHarness = {
  adopt: ReturnType<typeof vi.fn>
  assertCurrentConnection: ReturnType<typeof vi.fn>
  attachSession: ReturnType<typeof vi.fn>
  commit: ReturnType<typeof vi.fn>
  registerSessionSpecialist: ReturnType<typeof vi.fn>
  setLivePermissionProfile: ReturnType<typeof vi.fn>
  invalidatePermissionProfile: ReturnType<typeof vi.fn>
  clearTimer: ReturnType<typeof vi.fn>
  configure: ReturnType<typeof vi.fn>
  configurePermissionProfile: ReturnType<typeof vi.fn>
  connection: ClientConnection
  disconnectTimedOutConnection: ReturnType<typeof vi.fn>
  fireTimeout: () => void
  identityClaimedAtAdoption: () => boolean
  order: string[]
  observeProgress: (providerSessionId: string) => void
  providerSession: ActiveSession
  provision: ReturnType<typeof vi.fn>
  revokeSession: ReturnType<typeof vi.fn>
  registry: AcpSessionRegistry
  release: ReturnType<typeof vi.fn>
  backend: AcpBackendGenerationView
  request: ReturnType<typeof vi.fn>
  releaseForTransfer: () => Promise<string | undefined>
  reconfigure: (request?: Partial<AcpResumeSessionRequest>) => Promise<AcpCreateSessionResponse>
  refreshNotebookConnection: AcpProviderSessionResumer['refreshNotebookConnection']
  resume: (
    request?: Partial<AcpResumeSessionRequest>,
    writerTransfer?: AcpSessionWriterTransfer
  ) => Promise<AcpCreateSessionResponse>
  sessionSetupAppends: string[][]
  setTimer: ReturnType<typeof vi.fn>
  successorSession: ActiveSession
}

const createHarness = (options: HarnessOptions = {}): ResumerHarness => {
  const order: string[] = []
  let timerCallback: (() => void) | undefined
  let identityClaimedAtAdoption = false
  const sessionSetupAppends: string[][] = []
  // Capture wraps whichever backend the harness runs with (default or injected via initialBackend).
  const baseBackend = options.initialBackend ?? backend
  const capturingBackend: AcpBackendGenerationView = {
    ...baseBackend,
    framework: {
      ...baseBackend.framework,
      buildSessionSetup: (input) => {
        sessionSetupAppends.push([...(input.systemPromptAppends ?? [])])
        return baseBackend.framework.buildSessionSetup(input)
      }
    }
  }
  let currentBackend = capturingBackend
  const providerSession = {
    sessionId: options.providerSessionId ?? 'provider-session',
    dispose: vi.fn(() => order.push('session dispose'))
  } as unknown as ActiveSession
  const successorSession = {
    sessionId: 'successor-provider-session',
    dispose: vi.fn()
  } as unknown as ActiveSession
  const registry = new AcpSessionRegistry({
    foreignIdentityCollision: options.foreignIdentityCollision
  })
  vi.spyOn(registry, 'reserve').mockImplementation((input) => {
    order.push(input.reservation ? 'extend identity' : 'reserve identity')
    return AcpSessionRegistry.prototype.reserve.call(registry, input)
  })
  vi.spyOn(registry, 'publish').mockImplementation((...args) => {
    order.push('registry publish')
    return AcpSessionRegistry.prototype.publish.call(registry, ...args)
  })
  const request = vi.fn(async (method?: string) => {
    if (method === acp.methods.agent.session.close && options.supportsClose === false) {
      throw new Error('Method not found: session/close')
    }
    order.push('session/resume')
    if (options.invalidateDuringResume) {
      registry.invalidatePending()
      const successor = registry.reserve({
        sessionIds: ['stable-app-session', successorSession.sessionId],
        blockStartup: false
      })
      if (successor.collision) throw successor.collision
      registry.publish(successor.reservation, 'stable-app-session', {
        session: successorSession,
        cwd: '/successor-workspace',
        projectId: 'successor-project',
        frameworkId: 'claude-code',
        backendId: 'claude-code',
        permissionProfile
      })
      successor.reservation.release()
    }
    if (options.resumeError !== undefined) throw options.resumeError
    return { sessionId: providerSession.sessionId }
  })
  const attachSession = vi.fn(() => {
    order.push('sdk attach')
    if (options.attachError) throw options.attachError
    return providerSession
  })
  const connection = { agent: { request, attachSession } } as unknown as ClientConnection
  const registerSessionSpecialist = vi.fn()
  const revokeSession = vi.fn()
  const commit = vi.fn(() => order.push('capability commit'))
  const release = vi.fn(() => {
    order.push('capability release')
  })
  const adopt = vi.fn(
    async (
      stableAppSessionId: string,
      adoption: { identity: { release: () => void }; cwd: string }
    ) => {
      order.push('adopt fresh')
      identityClaimedAtAdoption = registry.isIdentityClaimed(stableAppSessionId)
      adoption.identity.release()
      return {
        sessionId: stableAppSessionId,
        cwd: adoption.cwd,
        frameworkId: 'claude-code' as const,
        backendId: 'claude-code',
        contextReset: true as const
      }
    }
  )
  const disconnectTimedOutConnection = vi.fn(async () => {
    order.push('disconnect')
    if (options.invalidatePendingOnTimeout !== false) registry.invalidatePending()
  })
  const configure = vi.fn(async (input: { backend: AcpBackendGenerationView }) => {
    order.push('configure')
    if (options.configureError) throw options.configureError
    if (configure.mock.calls.length === 1 && options.backendAfterFirstConfigure) {
      currentBackend = options.backendAfterFirstConfigure
    }
    return {
      permissionProfile,
      appliedModel: input.backend.session.effort,
      configOptions: undefined
    }
  })
  const configurePermissionProfile = vi.fn(async () => {
    order.push('configure permission')
    return permissionProfile
  })
  if (options.attached) {
    const attached = registry.reserve({
      sessionIds: ['stable-app-session', providerSession.sessionId],
      blockStartup: false
    })
    if (attached.collision) throw attached.collision
    registry.publish(attached.reservation, 'stable-app-session', {
      session: providerSession,
      cwd: '/old-workspace',
      projectId: 'old-project',
      frameworkId: currentBackend.framework.id,
      backendId: currentBackend.backendId,
      permissionProfile
    })
    attached.reservation.release()
    order.length = 0
  }
  const setTimer = vi.fn((callback: () => void) => {
    timerCallback = callback
    return {} as ReturnType<typeof setTimeout>
  })
  const clearTimer = vi.fn()
  const assertCurrentConnection = vi.fn()
  const setLivePermissionProfile = vi.fn()
  const invalidatePermissionProfile = vi.fn()
  const provision = vi.fn(async () => {
    order.push('capability provision')
    const mcpServers = options.capabilityMcpServers ?? []
    const descriptor = {
      role: 'primary' as const,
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
      release
    }
  })
  const resumer = new AcpProviderSessionResumer({
    defaultCwd: '/default',
    defaultProjectId: 'default-project',
    currentCwd: () => undefined,
    currentConnection: () => connection,
    ensureConnected:
      options.ensureConnected ??
      vi.fn(async () => {
        order.push('connect')
        return connection
      }),
    assertCurrentConnection,
    assertResumeAllowed: options.assertResumeAllowed,
    hasBridgeReasoningCheckpoint: options.hasBridgeReasoningCheckpoint,
    disconnectTimedOutConnection,
    resumeCapabilityAdvertised: () => options.supportsResume !== false,
    supportsSessionClose: () => options.supportsClose !== false,
    currentBackend: () => currentBackend,
    registry,
    reserveIdentity: (sessionId) =>
      registry.reserve({
        sessionIds: [sessionId],
        mayRenewAfterConnectionSetup: true,
        blockStartup: false
      }),
    capabilities: {
      provision,
      revokeSession,
      isWslSetupSession: options.isWslSetupSession
    },
    capabilityPolicy: options.capabilityPolicy ?? CURRENT_PRIMARY_SESSION_CAPABILITY_POLICY,
    configurator: { configure, configurePermissionProfile },
    adopter: { adopt },
    setLivePermissionProfile,
    invalidatePermissionProfile,
    ...('specialistIdentity' in options
      ? {
          resolveSpecialistIdentity: vi.fn(async (specialistId: string, frameworkId: string) =>
            typeof options.specialistIdentity === 'function'
              ? options.specialistIdentity(specialistId, frameworkId)
              : (options.specialistIdentity ?? undefined)
          )
        }
      : {}),
    ...(options.specialistSkills
      ? { resolveSpecialistSkills: vi.fn(async () => options.specialistSkills!) }
      : {}),
    registerSessionSpecialist,
    resolveProjectAgentContext: options.projectAgentContextError
      ? vi.fn(async () => {
          throw options.projectAgentContextError
        })
      : options.projectAgentContext
        ? vi.fn(async () => options.projectAgentContext)
        : undefined,
    updateCwd: () => order.push('cwd callback'),
    pushEvent: () => {
      order.push('event callback')
      if (options.observerError) throw options.observerError
    },
    emitState: () => {
      order.push('state callback')
      if (options.observerError) throw options.observerError
    },
    resumeTimeoutMs: 60_000,
    setTimer,
    clearTimer,
    diagnosticContext: () => ({})
  })
  const resume = (
    request: Partial<AcpResumeSessionRequest> = {},
    writerTransfer?: AcpSessionWriterTransfer
  ): Promise<AcpCreateSessionResponse> =>
    resumer.resume(
      {
        sessionId: 'stable-app-session',
        cwd: '/workspace',
        projectId: 'project-a',
        ...request
      },
      writerTransfer
    )
  const reconfigure = (
    request: Partial<AcpResumeSessionRequest> = {}
  ): Promise<AcpCreateSessionResponse> =>
    resumer.reconfigure({
      sessionId: 'stable-app-session',
      cwd: '/workspace',
      projectId: 'project-a',
      ...request
    })

  return {
    adopt,
    assertCurrentConnection,
    attachSession,
    backend: capturingBackend,
    commit,
    registerSessionSpecialist,
    setLivePermissionProfile,
    invalidatePermissionProfile,
    clearTimer,
    configure,
    configurePermissionProfile,
    connection,
    disconnectTimedOutConnection,
    fireTimeout: () => timerCallback?.(),
    identityClaimedAtAdoption: () => identityClaimedAtAdoption,
    order,
    observeProgress: (providerSessionId) => resumer.observeProgress(providerSessionId),
    providerSession,
    provision,
    revokeSession,
    registry,
    release,
    request,
    releaseForTransfer: () => resumer.releaseForTransfer('stable-app-session'),
    reconfigure,
    refreshNotebookConnection: (request) => resumer.refreshNotebookConnection(request),
    resume,
    sessionSetupAppends,
    setTimer,
    successorSession
  }
}

describe('AcpProviderSessionResumer', () => {
  it('adopts a fresh built-in Agent for an incompatible fallback ID but preserves explicit bindings', async () => {
    const initialBackend = {
      ...backend,
      backendId: 'open-science-agent',
      framework: getAgentFramework('open-science-agent')
    }
    const legacy = createHarness({ initialBackend })
    await expect(legacy.resume()).resolves.toMatchObject({
      sessionId: 'stable-app-session',
      contextReset: true
    })
    expect(legacy.request).not.toHaveBeenCalled()
    expect(legacy.adopt).toHaveBeenCalledOnce()

    const error = new Error('Session resume identity mismatch')
    const bound = createHarness({ initialBackend, resumeError: error })
    await expect(bound.resume({ providerSessionId: 'stable-app-session' })).rejects.toBe(error)
    expect(bound.request).toHaveBeenCalledOnce()
    expect(bound.adopt).not.toHaveBeenCalled()
  })

  it.each([true, false])(
    'refuses an unconfigured exporter before attaching or refreshing the Session (attached=%s)',
    async (attached) => {
      const harness = createHarness({
        attached,
        initialBackend: { ...backend, framework: getAgentFramework('open-science-agent') }
      })
      harness.request.mockResolvedValueOnce({ ready: false })
      const traced = { cwd: '/workspace', [taskRunTracing]: true }
      await expect(harness.resume(traced)).rejects.toThrow('OTLP_TRACES_ENDPOINT')
      expect(harness.request).toHaveBeenCalledOnce()
      expect(harness.request.mock.calls[0][0]).toBe(HARNESS_TRACE_READINESS_METHOD)
      expect(harness.configurePermissionProfile).not.toHaveBeenCalled()
      expect(harness.provision).not.toHaveBeenCalled()
      expect(harness.adopt).not.toHaveBeenCalled()
    }
  )

  it('preserves the selected CodeBuddy subscription site when refreshing Notebook credentials', async () => {
    const beforePromptDispatch = vi.fn().mockResolvedValue(undefined)
    const harness = createHarness({
      attached: true,
      initialBackend: {
        ...backend,
        backendId: 'codebuddy',
        modelRoute: 'codebuddy-subscription',
        framework: { ...backend.framework, id: 'codebuddy', beforePromptDispatch },
        adapter: { ...backend.adapter, codeBuddySharedSite: 'internal' }
      }
    })
    await harness.refreshNotebookConnection({
      sessionId: 'stable-app-session',
      cwd: '/workspace',
      mcpServers: [],
      assertCurrent: () => undefined
    })
    expect(beforePromptDispatch).toHaveBeenCalledWith(
      expect.objectContaining({ codeBuddySharedSite: 'internal' })
    )
  })

  it.each([
    codexResponsesBackend,
    {
      ...backend,
      backendId: 'open-science-agent',
      framework: getAgentFramework('open-science-agent')
    }
  ])(
    'refreshes the $backendId writer with new Notebook credentials without replacing history',
    async (initialBackend) => {
      const harness = createHarness({ attached: true, initialBackend })
      const attachment = harness.registry.lookup('stable-app-session')?.attachment
      await harness.refreshNotebookConnection({
        sessionId: 'stable-app-session',
        cwd: '/workspace',
        mcpServers: [
          {
            name: 'open-science-notebook',
            command: '/node',
            args: [],
            env: [{ name: 'TOKEN', value: 'fresh' }]
          }
        ],
        assertCurrent: () => undefined
      })
      expect(harness.request.mock.calls.map(([method]) => method)).toEqual([
        acp.methods.agent.session.close,
        acp.methods.agent.session.resume
      ])
      expect(harness.registry.lookup('stable-app-session')?.attachment).toBe(attachment)
      expect(harness.provision).not.toHaveBeenCalled()
      expect(harness.adopt).not.toHaveBeenCalled()
      expect(harness.providerSession.dispose).not.toHaveBeenCalled()
    }
  )
  it('waits for the closed Codex thread before refreshing Notebook credentials', async () => {
    const harness = createHarness({ attached: true, initialBackend: codexResponsesBackend })
    const sessionId = harness.providerSession.sessionId
    harness.request
      .mockResolvedValueOnce({})
      .mockRejectedValueOnce(
        acp.RequestError.internalError({
          details: `thread ${sessionId} is closing; retry thread/resume after the thread is closed`
        })
      )
      .mockResolvedValueOnce({ sessionId })

    await harness.refreshNotebookConnection({
      sessionId: 'stable-app-session',
      cwd: '/workspace',
      mcpServers: [],
      assertCurrent: () => undefined
    })

    expect(harness.request.mock.calls.map(([method]) => method)).toEqual([
      acp.methods.agent.session.close,
      acp.methods.agent.session.resume,
      acp.methods.agent.session.resume
    ])
    expect(harness.providerSession.dispose).not.toHaveBeenCalled()
  })

  it('blocks a cold Codex branch resume before contacting an occupied thread', async () => {
    const providerSessionId = '019abcde-1234-7000-8000-000000000001'
    const h = createHarness({
      attached: true,
      initialBackend: codexResponsesBackend,
      providerSessionId
    })

    await expect(h.resume({ sessionId: 'branch-local-sample', providerSessionId })).rejects.toThrow(
      'collision'
    )

    expect(h.request).not.toHaveBeenCalled()
    expect(h.registry.resolveAppSessionId(providerSessionId)).toBe('stable-app-session')
    expect(h.registry.isIdentityClaimed('branch-local-sample')).toBe(false)
  })

  it('never contacts a thread claimed by another session after a failed archive', async () => {
    const h = createHarness({
      attached: true,
      initialBackend: codexResponsesBackend,
      providerSessionId: '019abcde-1234-7000-8000-000000000001'
    })
    const writer = h.registry.lookup('stable-app-session')!.attachment!
    h.registry.detach(writer, { failedDeletionEpoch: 1 })
    const other = h.registry.reserve({ sessionIds: [writer.providerSessionId] })
    if (other.collision) throw other.collision
    try {
      await expect(h.resume({ projectId: 'old-project' })).rejects.toThrow('collision')
      expect(h.request).not.toHaveBeenCalled()
    } finally {
      other.reservation.release()
    }
  })

  it('retires a Codex writer after an unconfirmed Notebook close without sending another turn', async () => {
    const harness = createHarness({ attached: true, initialBackend: codexResponsesBackend })
    harness.request.mockRejectedValueOnce(new Error('close failed'))
    await expect(
      harness.refreshNotebookConnection({
        sessionId: 'stable-app-session',
        cwd: '/workspace',
        mcpServers: [],
        assertCurrent: () => undefined
      })
    ).rejects.toThrow('close failed')
    expect(harness.registry.entries(true)).toHaveLength(0)
    expect(harness.providerSession.dispose).toHaveBeenCalledOnce()
    expect(harness.request).toHaveBeenCalledOnce()
    expect(harness.adopt).not.toHaveBeenCalled()
  })

  it('detaches a closed writer when Notebook resume fails so retry can recover it', async () => {
    const harness = createHarness({
      attached: true,
      initialBackend: {
        ...backend,
        backendId: 'open-science-agent',
        framework: getAgentFramework('open-science-agent')
      }
    })
    harness.request
      .mockResolvedValueOnce({ sessionId: harness.providerSession.sessionId })
      .mockRejectedValueOnce(new Error('resume failed'))
    await expect(
      harness.refreshNotebookConnection({
        sessionId: 'stable-app-session',
        cwd: '/workspace',
        mcpServers: [],
        assertCurrent: () => undefined
      })
    ).rejects.toThrow('resume failed')
    expect(harness.registry.lookup('stable-app-session')?.attachment).toBeUndefined()
    expect(harness.providerSession.dispose).toHaveBeenCalledOnce()
  })
  it.each([undefined, 'native-missing'])(
    'adopts Pi history after missing native session (persisted id: %s)',
    async (providerSessionId) => {
      const harness = createHarness({
        initialBackend: {
          ...backend,
          framework: createPiFramework({
            assertApprovedAdapter: () => undefined,
            mapPermissionProfile: claudeCodeFramework.mapPermissionProfile
          }),
          backendId: 'pi'
        },
        resumeError: acp.RequestError.invalidParams(
          undefined,
          `unknown session: ${providerSessionId ?? 'stable-app-session'}`
        )
      })
      await expect(
        harness.resume({ providerSessionId, previousFrameworkId: 'pi', previousBackendId: 'pi' })
      ).resolves.toMatchObject({ sessionId: 'stable-app-session', contextReset: true })
      expect(harness.request).toHaveBeenCalledOnce()
      expect(harness.adopt).toHaveBeenCalledOnce()
      expect(harness.release).toHaveBeenCalledWith({ ownsStableIdentity: true })
    }
  )

  it('adopts an independent context in the original conversation when historical ownership is unknown', async () => {
    const assertResumeAllowed = vi
      .fn()
      .mockRejectedValue(
        new PreviousAgentContextUnavailableError('Previous agent cleanup is unconfirmed.')
      )
    const harness = createHarness({ assertResumeAllowed })
    await expect(harness.resume({ providerSessionId: 'old-context' })).resolves.toMatchObject({
      sessionId: 'stable-app-session',
      contextReset: true
    })
    expect(harness.request).not.toHaveBeenCalled()
    expect(harness.adopt).toHaveBeenCalledOnce()
  })

  it('checks cleanup admission before provisioning or closing a persisted Codex writer, and retries it', async () => {
    const cleanupFailure = new Error('Session not found: unresolved cleanup evidence')
    const assertResumeAllowed = vi
      .fn<() => Promise<void>>()
      .mockRejectedValueOnce(cleanupFailure)
      .mockResolvedValue(undefined)
    const harness = createHarness({
      assertResumeAllowed,
      initialBackend: {
        ...codexResponsesBackend,
        session: {
          ...codexResponsesBackend.session,
          options: {
            openScienceSkillRuntime: {
              command: '/node',
              entryPath: '/main.js',
              root: '/codex',
              skillsDirectory: '/codex/skills'
            }
          }
        }
      }
    })
    const request = {
      providerSessionId: '019fb8c8-6c66-7f22-9653-17b5b287dbbb',
      previousFrameworkId: 'codex' as const,
      previousBackendId: codexResponsesBackend.backendId
    }

    await expect(harness.resume(request)).rejects.toBe(cleanupFailure)
    expect(assertResumeAllowed).toHaveBeenCalledWith('codex', request.providerSessionId)
    expect(harness.provision).not.toHaveBeenCalled()
    expect(harness.request).not.toHaveBeenCalled()
    expect(harness.adopt).not.toHaveBeenCalled()
    expect(harness.registry.isIdentityClaimed('stable-app-session')).toBe(false)

    await expect(harness.resume(request)).resolves.toMatchObject({
      sessionId: 'stable-app-session'
    })
    expect(assertResumeAllowed).toHaveBeenCalledTimes(2)
    expect(harness.request.mock.calls.map(([method]) => method)).toEqual([
      acp.methods.agent.session.close,
      acp.methods.agent.session.resume
    ])
  })

  it.each([
    { previousFrameworkId: 'opencode' as const },
    { specialistBindingPending: true as const },
    { sessionId: 'stable-app-session', [freshSessionAttachment]: true }
  ])('does not gate fresh provider adoption on unrelated cleanup evidence: %j', async (request) => {
    const assertResumeAllowed = vi.fn().mockRejectedValue(new Error('cleanup incomplete'))
    const harness = createHarness({ assertResumeAllowed })

    await expect(harness.resume(request)).resolves.toMatchObject({ contextReset: true })
    expect(assertResumeAllowed).not.toHaveBeenCalled()
    expect(harness.adopt).toHaveBeenCalledOnce()
  })

  it('keeps an attached Session usable while unrelated provider cleanup is pending', async () => {
    const assertResumeAllowed = vi.fn().mockRejectedValue(new Error('cleanup incomplete'))
    const harness = createHarness({ attached: true, assertResumeAllowed })

    await expect(harness.resume()).resolves.toMatchObject({ sessionId: 'stable-app-session' })
    expect(assertResumeAllowed).not.toHaveBeenCalled()
    expect(harness.configurePermissionProfile).toHaveBeenCalledOnce()
    expect(harness.request).not.toHaveBeenCalled()
    expect(harness.registry.lookup('stable-app-session')?.attachment?.session).toBe(
      harness.providerSession
    )
  })

  it.each(['connection', 'identity', 'timeout'] as const)(
    'does not acquire a writer after cleanup admission outlives its %s',
    async (invalidation) => {
      const admission = Promise.withResolvers<void>()
      const assertResumeAllowed = vi.fn(() => admission.promise)
      const harness = createHarness({ assertResumeAllowed })
      const resumed = harness.resume({ providerSessionId: 'provider-session' })
      const rejection = expect(resumed).rejects.toThrow(
        invalidation === 'timeout' ? 'timed out' : 'superseded'
      )
      await vi.waitFor(() => expect(assertResumeAllowed).toHaveBeenCalledOnce())
      if (invalidation === 'connection') {
        harness.assertCurrentConnection.mockImplementation(() => {
          throw new Error('ACP session startup was superseded.')
        })
      } else if (invalidation === 'identity') {
        harness.registry.invalidatePending()
      } else {
        harness.fireTimeout()
        await rejection
      }
      admission.resolve()
      await rejection
      // Drain the late admission continuation after timeout before checking its side effects.
      await admission.promise
      await Promise.resolve()
      expect(harness.provision).not.toHaveBeenCalled()
      expect(harness.request).not.toHaveBeenCalled()
      expect(harness.adopt).not.toHaveBeenCalled()
      expect(harness.registry.isIdentityClaimed('stable-app-session')).toBe(false)
    }
  )

  it('preserves confirmed writer transfer despite unrelated historical cleanup debt', async () => {
    const assertResumeAllowed = vi.fn().mockRejectedValue(new Error('historical cleanup debt'))
    const harness = createHarness({ attached: true, assertResumeAllowed })
    const providerSessionId = await harness.releaseForTransfer()
    expect(providerSessionId).toBe('provider-session')
    const transfer = { providerSessionId: providerSessionId!, writerReleased: true }

    await expect(harness.resume({}, transfer)).resolves.toMatchObject({
      sessionId: 'stable-app-session'
    })
    expect(assertResumeAllowed).not.toHaveBeenCalled()
    expect(transfer.writerReleased).toBe(false)
    expect(harness.adopt).not.toHaveBeenCalled()
  })

  it.each([codexResponsesBackend, codexResponsesCompatibilityBackend, codexBridgeBackend])(
    'retries only a confirmed Codex writer handoff on $modelRoute',
    async (initialBackend) => {
      const threadId = '12345678-1234-4234-8234-123456789abc'
      const harness = createHarness({
        initialBackend: { ...initialBackend, providerContinuityToken: 'same-provider' },
        providerSessionId: threadId
      })
      const busy = acp.RequestError.invalidRequest({ reason: 'thread_active_writer', threadId })
      const request = {
        providerSessionId: threadId,
        providerContinuityToken: 'same-provider',
        previousBackendId: initialBackend.backendId,
        previousFrameworkId: 'codex' as const
      }
      harness.request.mockRejectedValueOnce(busy)
      await expect(harness.resume(request)).rejects.toBe(busy)
      expect(harness.request).toHaveBeenCalledTimes(1)

      harness.request.mockRejectedValueOnce(busy)
      await expect(
        harness.resume(request, { providerSessionId: threadId, writerReleased: true })
      ).resolves.toMatchObject({ sessionId: 'stable-app-session' })
      expect(harness.request).toHaveBeenCalledTimes(3)
      expect(harness.attachSession).toHaveBeenCalledOnce()
      expect(harness.adopt).not.toHaveBeenCalled()
    }
  )

  it('abandons a Codex handoff retry when the resume times out', async () => {
    const threadId = '12345678-1234-4234-8234-123456789abc'
    const harness = createHarness({
      initialBackend: codexResponsesBackend,
      providerSessionId: threadId
    })
    const rejected = Promise.withResolvers<void>()
    harness.request.mockImplementationOnce(async () => {
      rejected.resolve()
      throw acp.RequestError.invalidRequest({ reason: 'thread_active_writer', threadId })
    })
    const result = harness.resume({}, { providerSessionId: threadId, writerReleased: true })
    const failure = expect(result).rejects.toThrow('timed out')
    await rejected.promise
    harness.fireTimeout()
    await failure
    expect(harness.request).toHaveBeenCalledOnce()
    expect(harness.attachSession).not.toHaveBeenCalled()
  })

  it('does not trust an unconfirmed writer transfer', async () => {
    const transfer = { providerSessionId: 'provider-session', writerReleased: false }
    const cleanupFailure = new Error('historical cleanup debt')
    const assertResumeAllowed = vi.fn().mockRejectedValue(cleanupFailure)
    const harness = createHarness({ attached: true, assertResumeAllowed })
    await harness.releaseForTransfer()
    harness.request.mockClear()

    await expect(harness.resume({}, transfer)).rejects.toBe(cleanupFailure)
    expect(assertResumeAllowed).toHaveBeenCalledOnce()
    expect(harness.request).not.toHaveBeenCalled()
    expect(harness.provision).not.toHaveBeenCalled()
    expect(harness.adopt).not.toHaveBeenCalled()
  })

  it('does not trust a writer transfer whose provider identity changes during connection setup', async () => {
    const cleanupFailure = new Error('historical cleanup debt')
    const assertResumeAllowed = vi.fn().mockRejectedValue(cleanupFailure)
    const transfer = { providerSessionId: 'provider-session', writerReleased: true }
    const harness: ResumerHarness = createHarness({
      assertResumeAllowed,
      ensureConnected: async () => {
        transfer.providerSessionId = 'another-provider-session'
        return harness.connection
      }
    })

    await expect(harness.resume({}, transfer)).rejects.toBe(cleanupFailure)
    expect(assertResumeAllowed).toHaveBeenCalledOnce()
    expect(harness.request).not.toHaveBeenCalled()
    expect(harness.provision).not.toHaveBeenCalled()
    expect(harness.adopt).not.toHaveBeenCalled()
  })

  it('does not carry attached-writer provenance across a replacement connection', async () => {
    const cleanupFailure = new Error('historical cleanup debt')
    const assertResumeAllowed = vi.fn().mockRejectedValue(cleanupFailure)
    const connected = Promise.withResolvers<ClientConnection>()
    const ensureConnected = vi.fn(() => connected.promise)
    const harness = createHarness({ attached: true, assertResumeAllowed, ensureConnected })
    const reconfigured = harness.reconfigure()
    const rejection = expect(reconfigured).rejects.toBe(cleanupFailure)
    await vi.waitFor(() => expect(ensureConnected).toHaveBeenCalledOnce())
    connected.resolve({ ...harness.connection } as ClientConnection)

    await rejection
    expect(assertResumeAllowed).toHaveBeenCalledOnce()
    expect(harness.request).not.toHaveBeenCalled()
    expect(harness.provision).not.toHaveBeenCalled()
    expect(harness.adopt).not.toHaveBeenCalled()
  })

  it('coalesces overlapping releases of the same provider writer', async () => {
    const h = createHarness({ attached: true, initialBackend: codexResponsesBackend })
    let finish!: () => void
    h.request.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve
        })
    )
    const first = h.releaseForTransfer()
    const second = h.releaseForTransfer()
    expect(h.request).toHaveBeenCalledOnce()
    finish()
    await expect(first).resolves.toBe('provider-session')
    await expect(second).resolves.toBe('provider-session')
    expect(h.providerSession.dispose).toHaveBeenCalledOnce()
  })

  it.each([codexResponsesBackend, codexBridgeBackend, codexResponsesCompatibilityBackend])(
    'closes only the provider writer and retains resume identity for $modelRoute',
    async (initialBackend) => {
      const h = createHarness({ attached: true, initialBackend })
      await expect(h.releaseForTransfer()).resolves.toBe('provider-session')
      expect(h.request).toHaveBeenCalledExactlyOnceWith(
        acp.methods.agent.session.close,
        { sessionId: 'provider-session' },
        { cancellationSignal: expect.any(AbortSignal) }
      )
      expect(h.registry.lookup('stable-app-session')?.attachment).toBeUndefined()
      expect(h.registry.lookup('stable-app-session')?.aggregate.snapshot().projectId).toBe(
        'old-project'
      )
      expect(h.providerSession.dispose).toHaveBeenCalledOnce()
      expect(h.disconnectTimedOutConnection).not.toHaveBeenCalled()
      await expect(h.releaseForTransfer()).resolves.toBeUndefined()
      expect(h.request).toHaveBeenCalledOnce()
    }
  )

  it('preserves the attachment when closing the writer fails', async () => {
    const h = createHarness({ attached: true, initialBackend: codexResponsesBackend })
    h.request.mockRejectedValueOnce(new Error('close failed'))
    await expect(h.releaseForTransfer()).rejects.toThrow('close failed')
    expect(h.registry.lookup('stable-app-session')?.attachment).toBeDefined()
    expect(h.providerSession.dispose).not.toHaveBeenCalled()
  })

  it.each(['success', 'failure'] as const)(
    'serializes release retries after timeout until late %s',
    async (outcome) => {
      const h = createHarness({ attached: true, initialBackend: codexResponsesBackend })
      let finish!: () => void
      let fail!: (error: Error) => void
      h.request.mockImplementationOnce(
        () =>
          new Promise<void>((resolve, reject) => {
            finish = resolve
            fail = reject
          })
      )
      const first = h.releaseForTransfer()
      const rejection = expect(first).rejects.toThrow('timed out')
      h.fireTimeout()
      await rejection
      const retry = h.releaseForTransfer()
      expect(h.request).toHaveBeenCalledOnce()
      expect(h.request.mock.calls[0][2].cancellationSignal.aborted).toBe(false)
      if (outcome === 'success') {
        finish()
        await expect(retry).resolves.toBe('provider-session')
        expect(h.providerSession.dispose).toHaveBeenCalledOnce()
      } else {
        const rejected = expect(retry).rejects.toThrow('close failed')
        fail(new Error('close failed'))
        await rejected
        await expect(h.releaseForTransfer()).resolves.toBe('provider-session')
        expect(h.request).toHaveBeenCalledTimes(2)
      }
    }
  )

  it('keeps a late successful release discoverable until retry consumes it', async () => {
    const h = createHarness({ attached: true, initialBackend: codexResponsesBackend })
    let finish!: () => void
    h.request.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve
        })
    )
    const first = h.releaseForTransfer()
    const rejected = expect(first).rejects.toThrow('timed out')
    h.fireTimeout()
    await rejected
    finish()
    await Promise.resolve()
    await Promise.resolve()
    expect(h.registry.lookup('stable-app-session')?.attachment).toBeDefined()
    await expect(h.releaseForTransfer()).resolves.toBe('provider-session')
    expect(h.request).toHaveBeenCalledOnce()
    expect(h.registry.lookup('stable-app-session')?.attachment).toBeUndefined()
  })

  it.each([codexResponsesBackend, codexBridgeBackend, codexResponsesCompatibilityBackend])(
    'blocks reconfiguration until a timed-out writer release is recovered for $modelRoute',
    async (initialBackend) => {
      const h = createHarness({
        attached: true,
        initialBackend: { ...initialBackend, providerContinuityToken: 'same-provider' },
        providerSessionId: '019fb8c8-6c66-7f22-9653-17b5b287dbbb'
      })
      let finish!: () => void
      h.request.mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            finish = resolve
          })
      )
      const release = h.releaseForTransfer()
      const timedOut = expect(release).rejects.toThrow('timed out')
      h.fireTimeout()
      await timedOut
      await expect(h.reconfigure()).rejects.toThrow('Resume the Session first')
      expect(h.request).toHaveBeenCalledOnce()
      expect(h.providerSession.dispose).not.toHaveBeenCalled()
      finish()
      await Promise.resolve()
      await expect(h.reconfigure()).rejects.toThrow('Resume the Session first')
      expect(h.request).toHaveBeenCalledOnce()
      const recovery = {
        previousFrameworkId: 'codex',
        previousBackendId: initialBackend.backendId,
        providerContinuityToken: 'same-provider'
      } as const
      await h.resume(recovery)
      expect(
        h.request.mock.calls.filter(([method]) => method === acp.methods.agent.session.close)
      ).toHaveLength(1)
      await expect(h.reconfigure(recovery)).resolves.toMatchObject({
        sessionId: 'stable-app-session'
      })
    }
  )

  it('waits for a timed-out close before resuming the original attached model', async () => {
    const h = createHarness({
      attached: true,
      initialBackend: codexResponsesBackend,
      providerSessionId: '019fb8c8-6c66-7f22-9653-17b5b287dbbb'
    })
    let finish!: () => void
    h.request.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve
        })
    )
    const first = h.releaseForTransfer()
    const rejected = expect(first).rejects.toThrow('timed out')
    h.fireTimeout()
    await rejected
    const resumed = h.resume({
      previousFrameworkId: 'codex',
      previousBackendId: codexResponsesBackend.backendId
    })
    await Promise.resolve()
    expect(h.request).toHaveBeenCalledOnce()
    h.request.mockRejectedValueOnce(new Error('provider unavailable'))
    const failed = expect(resumed).rejects.toThrow('provider unavailable')
    finish()
    await failed
    await h.resume({
      previousFrameworkId: 'codex',
      previousBackendId: codexResponsesBackend.backendId
    })
    expect(h.request.mock.calls.map(([method]) => method)).toEqual([
      acp.methods.agent.session.close,
      acp.methods.agent.session.resume,
      acp.methods.agent.session.resume
    ])
  })

  it('discards stale release confirmation without detaching a replacement', async () => {
    const h = createHarness({ attached: true, initialBackend: codexResponsesBackend })
    let finish!: () => void
    h.request.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve
        })
    )
    const first = h.releaseForTransfer()
    const rejected = expect(first).rejects.toThrow('timed out')
    h.fireTimeout()
    await rejected
    finish()
    await Promise.resolve()
    const old = h.registry.lookup('stable-app-session')!.attachment!
    h.registry.detach(old, 'connection')
    const successor = h.registry.reserve({
      sessionIds: ['stable-app-session', h.successorSession.sessionId],
      blockStartup: false
    })
    if (successor.collision) throw successor.collision
    h.registry.publish(successor.reservation, 'stable-app-session', {
      session: h.successorSession,
      projectId: 'old-project',
      cwd: '/workspace',
      frameworkId: 'codex',
      backendId: 'codex',
      permissionProfile
    })
    successor.reservation.release()
    await expect(h.releaseForTransfer()).rejects.toThrow('superseded')
    expect(h.successorSession.dispose).not.toHaveBeenCalled()
    await expect(h.releaseForTransfer()).resolves.toBe('successor-provider-session')
    expect(h.request).toHaveBeenCalledTimes(2)
  })

  it('does not disconnect sibling Sessions when writer close times out', async () => {
    const h = createHarness({ attached: true, initialBackend: codexResponsesBackend })
    h.request.mockImplementationOnce(() => new Promise(() => undefined))
    const release = h.releaseForTransfer()
    const rejection = expect(release).rejects.toThrow('timed out')
    h.fireTimeout()
    await rejection
    expect(h.registry.lookup('stable-app-session')?.attachment).toBeDefined()
    expect(h.disconnectTimedOutConnection).not.toHaveBeenCalled()
  })

  it.each([
    ['Responses', false, codexResponsesBackend],
    ['Chat', false, codexBridgeBackend],
    ['Responses', true, codexResponsesBackend],
    ['Chat', true, codexBridgeBackend]
  ] as const)(
    'rejects unsupported %s Skill scope refresh before requests or detach (attached: %s)',
    async (_route, attached, initialBackend) => {
      const harness = createHarness({
        attached,
        supportsClose: false,
        initialBackend: {
          ...initialBackend,
          providerContinuityToken: 'same-provider',
          session: {
            ...initialBackend.session,
            options: {
              openScienceSkillRuntime: {
                command: '/node',
                entryPath: '/main.js',
                root: '/codex',
                skillsDirectory: '/codex/skills'
              }
            }
          }
        },
        providerSessionId: '019fb8c8-6c66-7f22-9653-17b5b287dbbb'
      })
      const originalAttachment = harness.registry.lookup('stable-app-session')?.attachment
      await expect(
        attached
          ? harness.reconfigure()
          : harness.resume({
              providerSessionId: harness.providerSession.sessionId,
              providerContinuityToken: 'same-provider'
            })
      ).rejects.toThrow('does not support session/close; cannot safely refresh the Skill scope')
      expect(harness.request).not.toHaveBeenCalled()
      expect(harness.provision).not.toHaveBeenCalled()
      expect(harness.adopt).not.toHaveBeenCalled()
      expect(harness.registry.lookup('stable-app-session')?.attachment).toBe(originalAttachment)
      expect(harness.providerSession.dispose).not.toHaveBeenCalled()
    }
  )

  it('merges framework-contributed MCP servers into session/resume', async () => {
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
      capabilityMcpServers: [capabilityServer],
      initialBackend: {
        ...backend,
        framework: {
          ...claudeCodeFramework,
          buildSessionSetup: () => ({ mcpServers: [skillServer] })
        }
      }
    })

    await harness.resume()

    expect(harness.request).toHaveBeenCalledWith(
      acp.methods.agent.session.resume,
      expect.objectContaining({ mcpServers: [capabilityServer, skillServer] }),
      expect.objectContaining({ cancellationSignal: expect.any(AbortSignal) })
    )
  })

  it('resumes with one redacted WSL shell prompt after persistent instructions', async () => {
    const contract = shellRuntimeAgentContract({
      kind: 'wsl2-bash',
      profileId: 'private-profile',
      distro: 'Ubuntu-22.04',
      user: 'researcher'
    })
    const harness = createHarness({
      descriptorCapabilities: ['notebook'],
      shellRuntimeAgentContract: contract,
      providerSessionId: '019fb8c8-6c66-7f22-9653-17b5b287dbbb',
      initialBackend: {
        ...codexResponsesBackend,
        prompt: {
          systemPromptAppends: [],
          persistentSystemPrompt: 'Baked Codex developer instructions.'
        }
      }
    })

    await harness.resume({
      providerSessionId: '019fb8c8-6c66-7f22-9653-17b5b287dbbb'
    })

    const setupText = harness.sessionSetupAppends.flat().join('\n')
    expect(setupText.match(/Notebook `bash_execute` is bound to WSL2 Bash/g)).toHaveLength(1)
    expect(setupText).not.toMatch(/private-profile|Ubuntu-22\.04|researcher/)
    const prefix = harness.registry
      .lookup('stable-app-session')
      ?.aggregate.snapshot().sessionSetupPromptPrefix
    expect(prefix).toContain('host and workspace path are Windows')
    expect(prefix).not.toContain('Baked Codex developer instructions.')
  })

  it.each([
    ['claude-code', backend, {}],
    ['opencode', opencodeBackend, {}],
    ['codex-response', codexResponsesBackend, {}],
    [
      'codex-bridge',
      { ...codexBridgeBackend, providerContinuityToken: 'bridge-token' },
      { providerContinuityToken: 'bridge-token' }
    ]
  ] as const)(
    'registers the restored %s Specialist under the stable app identity',
    async (_route, initialBackend, request) => {
      const harness = createHarness({
        initialBackend,
        specialistIdentity: { append: 'identity', prefix: 'specialist' },
        providerSessionId: '019fb8c8-6c66-7f22-9653-17b5b287dbbb'
      })
      await harness.resume({
        specialistId: 'specialist-1',
        providerSessionId: '019fb8c8-6c66-7f22-9653-17b5b287dbbb',
        previousFrameworkId: initialBackend.framework.id,
        previousBackendId: initialBackend.backendId,
        ...request
      })
      expect(harness.registerSessionSpecialist).toHaveBeenCalledWith(
        'stable-app-session',
        'specialist-1'
      )
      expect(harness.registerSessionSpecialist.mock.invocationCallOrder[0]).toBeGreaterThan(
        harness.commit.mock.invocationCallOrder[0]
      )
      harness.registerSessionSpecialist.mockClear()
      await harness.resume({ specialistId: 'specialist-1' })
      expect(harness.registerSessionSpecialist).toHaveBeenCalledWith(
        'stable-app-session',
        'specialist-1'
      )
    }
  )

  it.each([
    ['claude-code', backend],
    ['opencode', opencodeBackend],
    ['codex-response', codexResponsesBackend],
    ['codex-bridge', codexBridgeBackend],
    [
      'open-science-agent',
      {
        ...backend,
        backendId: 'open-science-agent',
        framework: getAgentFramework('open-science-agent')
      }
    ]
  ] as const)(
    'reconfigures an attached %s Session with one compatible resume and no replay adoption',
    async (_route, initialBackend) => {
      const providerSessionId =
        initialBackend.framework.id === 'codex'
          ? '019fb8c8-6c66-7f22-9653-17b5b287dbbb'
          : 'provider-session'
      const assertResumeAllowed = vi.fn().mockRejectedValue(new Error('historical cleanup debt'))
      const harness = createHarness({
        attached: true,
        assertResumeAllowed,
        capabilityMcpServers: [
          { name: 'literature', type: 'http', url: 'http://localhost/literature', headers: [] }
        ],
        initialBackend: {
          ...initialBackend,
          session: {
            ...initialBackend.session,
            options: {
              openScienceSkillRuntime: {
                command: '/node',
                entryPath: '/main.js',
                root: '/codex',
                skillsDirectory: '/codex/skills'
              }
            }
          }
        },
        providerSessionId
      })

      const { aggregate } = harness.registry.lookup('stable-app-session')!
      const context = aggregate.providerContextKey(harness.providerSession)
      expect(context).toBeDefined()
      const replacement = {
        sessionId: providerSessionId,
        dispose: vi.fn()
      } as unknown as ActiveSession
      harness.attachSession.mockReturnValueOnce(replacement)

      await expect(harness.reconfigure()).resolves.toMatchObject({
        sessionId: 'stable-app-session',
        providerSessionId
      })

      expect(aggregate.activeSession()).toBe(replacement)
      expect(aggregate.providerContextKey(replacement)).toBe(context)
      expect(assertResumeAllowed).not.toHaveBeenCalled()
      expect(harness.providerSession.dispose).toHaveBeenCalledOnce()
      expect(harness.registerSessionSpecialist).toHaveBeenCalledWith(
        'stable-app-session',
        undefined
      )
      expect(harness.registerSessionSpecialist.mock.invocationCallOrder[0]).toBeGreaterThan(
        harness.commit.mock.invocationCallOrder[0]
      )
      if (
        initialBackend.framework.id === 'codex' ||
        initialBackend.framework.id === 'open-science-agent'
      ) {
        expect(harness.request.mock.calls.map((call) => call[0])).toEqual([
          acp.methods.agent.session.close,
          acp.methods.agent.session.resume
        ])
      } else {
        expect(harness.request).toHaveBeenCalledOnce()
      }
      expect(harness.provision).toHaveBeenCalledOnce()
      expect(harness.adopt).not.toHaveBeenCalled()
    }
  )

  it.each([true, false])(
    'checks bridge continuity for the persisted provider and project session (available=%s)',
    async (available) => {
      const providerSessionId = '019fb8c8-6c66-7f22-9653-17b5b287dbbb'
      const hasBridgeReasoningCheckpoint = vi.fn(() => available)
      const harness = createHarness({
        initialBackend: { ...codexBridgeBackend, providerContinuityToken: 'current-bridge' },
        providerSessionId,
        hasBridgeReasoningCheckpoint
      })

      const result = await harness.resume({
        providerSessionId,
        providerContinuityToken: 'previous-bridge'
      })

      expect(hasBridgeReasoningCheckpoint).toHaveBeenCalledWith(
        harness.connection,
        providerSessionId,
        { projectId: 'project-a', sessionId: 'stable-app-session' }
      )
      if (available) {
        expect(result.providerSessionId).toBe(providerSessionId)
        expect(harness.adopt).not.toHaveBeenCalled()
      } else {
        expect(harness.request).not.toHaveBeenCalled()
        expect(harness.adopt).toHaveBeenCalledOnce()
      }
    }
  )

  it('records a fixed missing-rollout reason without retaining the provider payload', async () => {
    diagnosticLogs.info.mockClear()
    diagnosticLogs.error.mockClear()
    const secret = 'private-research-credential-and-path'
    const resumeError = Object.assign(new Error('Internal error'), {
      code: -32603,
      data: {
        details: 'no rollout found for thread id 019fb8c8-6c66-7f22-9653-17b5b287dbbb',
        prompt: secret,
        credential: secret
      },
      stack: secret
    })
    const harness = createHarness({
      attached: true,
      initialBackend: codexResponsesBackend,
      providerSessionId: '019fb8c8-6c66-7f22-9653-17b5b287dbbb',
      resumeError
    })

    await expect(harness.reconfigure()).rejects.toBe(resumeError)

    expect(diagnosticLogs.error).toHaveBeenCalledWith(
      'operation failed',
      expect.objectContaining({
        operation: 'acp-provider-resume-rejection',
        frameworkId: 'codex',
        modelRoute: 'codex-responses',
        reason: 'codex-rollout-not-found',
        disposition: 'adoptable',
        contextReplacementAllowed: false,
        errorCategory: 'request'
      })
    )
    const logs = JSON.stringify([
      ...diagnosticLogs.info.mock.calls,
      ...diagnosticLogs.error.mock.calls
    ])
    expect(logs).not.toContain(secret)
    expect(logs).not.toContain('019fb8c8-6c66-7f22-9653-17b5b287dbbb')
    expect(harness.adopt).not.toHaveBeenCalled()
  })

  it('does not silently adopt a fresh context when capability reconfiguration cannot resume', async () => {
    const harness = createHarness({
      attached: true,
      resumeError: { code: -32002, message: 'Resource not found' }
    })

    const { aggregate } = harness.registry.lookup('stable-app-session')!
    const context = aggregate.providerContextKey(harness.providerSession)
    expect(context).toBeDefined()

    await expect(harness.reconfigure()).rejects.toEqual({
      code: -32002,
      message: 'Resource not found'
    })
    expect(aggregate.activeSession()).toBe(harness.providerSession)
    expect(aggregate.providerContextKey(harness.providerSession)).toBe(context)
    expect(harness.adopt).not.toHaveBeenCalled()
  })

  it('does not restore a closed Codex attachment when scope reconfiguration fails', async () => {
    const harness = createHarness({
      attached: true,
      initialBackend: {
        ...codexResponsesBackend,
        session: {
          ...codexResponsesBackend.session,
          options: {
            openScienceSkillRuntime: {
              command: '/node',
              entryPath: '/main.js',
              root: '/codex',
              skillsDirectory: '/codex/skills'
            }
          }
        }
      },
      providerSessionId: '019fb8c8-6c66-7f22-9653-17b5b287dbbb',
      configureError: new Error('configuration failed')
    })
    await expect(harness.reconfigure()).rejects.toThrow('configuration failed')
    expect(harness.registry.lookup('stable-app-session')?.attachment).toBeUndefined()
    expect(harness.adopt).not.toHaveBeenCalled()
    expect(harness.release).toHaveBeenCalled()
  })

  it('restores an attached built-in Agent Session when reconfiguration fails before a confirmed close', async () => {
    const harness = createHarness({
      attached: true,
      supportsClose: false,
      initialBackend: {
        ...backend,
        backendId: 'open-science-agent',
        framework: getAgentFramework('open-science-agent')
      },
      resumeError: new Error('resume failed')
    })
    const { aggregate } = harness.registry.lookup('stable-app-session')!

    await expect(harness.reconfigure()).rejects.toThrow('resume failed')

    expect(aggregate.activeSession()).toBe(harness.providerSession)
    expect(harness.providerSession.dispose).not.toHaveBeenCalled()
    expect(harness.revokeSession).not.toHaveBeenCalled()
  })

  it('leaves the built-in Agent Session detached and revoked when its close times out', async () => {
    const harness = createHarness({
      attached: true,
      initialBackend: {
        ...backend,
        backendId: 'open-science-agent',
        framework: getAgentFramework('open-science-agent')
      }
    })
    harness.request.mockImplementationOnce(() => new Promise(() => undefined))

    const reconfigured = harness.reconfigure()
    const rejection = expect(reconfigured).rejects.toThrow('ACP Session close timed out.')
    await vi.waitFor(() => expect(harness.request).toHaveBeenCalledOnce())
    harness.fireTimeout()
    await rejection

    expect(harness.disconnectTimedOutConnection).toHaveBeenCalled()
    expect(harness.registry.lookup('stable-app-session')?.attachment).toBeUndefined()
    expect(harness.revokeSession).toHaveBeenCalledExactlyOnceWith('stable-app-session')
    expect(harness.adopt).not.toHaveBeenCalled()
  })

  it('waits for a timed-out built-in Agent close before retrying resume', async () => {
    const harness = createHarness({
      attached: true,
      initialBackend: {
        ...backend,
        backendId: 'open-science-agent',
        framework: getAgentFramework('open-science-agent')
      }
    })
    const close = Promise.withResolvers<{ sessionId: string }>()
    harness.request.mockImplementationOnce(() => close.promise)

    const first = harness.reconfigure()
    const rejected = expect(first).rejects.toThrow('ACP Session close timed out.')
    await vi.waitFor(() => expect(harness.request).toHaveBeenCalledOnce())
    harness.fireTimeout()
    await rejected

    const replacement = {
      sessionId: 'provider-session',
      dispose: vi.fn()
    } as unknown as ActiveSession
    harness.attachSession.mockReturnValueOnce(replacement)
    const retry = harness.reconfigure()
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(harness.request.mock.calls.map((call) => call[0])).toEqual([
      acp.methods.agent.session.close
    ])
    close.resolve({ sessionId: 'provider-session' })
    await expect(retry).resolves.toMatchObject({ providerSessionId: 'provider-session' })
    expect(harness.request.mock.calls.map((call) => call[0])).toEqual([
      acp.methods.agent.session.close,
      acp.methods.agent.session.resume
    ])
  })

  it('blocks retry while a pending built-in close fails on the same connection', async () => {
    const harness = createHarness({
      attached: true,
      initialBackend: {
        ...backend,
        backendId: 'open-science-agent',
        framework: getAgentFramework('open-science-agent')
      }
    })
    const close = Promise.withResolvers<{ sessionId: string }>()
    harness.request.mockImplementationOnce(() => close.promise)

    const first = harness.reconfigure()
    const rejected = expect(first).rejects.toThrow('ACP Session close timed out.')
    await vi.waitFor(() => expect(harness.request).toHaveBeenCalledOnce())
    harness.fireTimeout()
    await rejected

    const retry = harness.reconfigure()
    await new Promise((resolve) => setTimeout(resolve, 20))
    close.reject(new Error('close failed'))
    await expect(retry).rejects.toThrow('close failed')
    await expect(harness.resume()).rejects.toThrow('close failed')
    expect(harness.request.mock.calls.map((call) => call[0])).toEqual([
      acp.methods.agent.session.close
    ])
  })

  it('restores the attachment and allows retry when the built-in close rejects immediately', async () => {
    const harness = createHarness({
      attached: true,
      initialBackend: {
        ...backend,
        backendId: 'open-science-agent',
        framework: getAgentFramework('open-science-agent')
      }
    })
    harness.request.mockImplementationOnce(async () => {
      throw new Error('close failed')
    })

    await expect(harness.reconfigure()).rejects.toThrow('close failed')
    expect(harness.registry.lookup('stable-app-session')?.attachment?.session).toBe(
      harness.providerSession
    )

    const replacement = {
      sessionId: 'provider-session',
      dispose: vi.fn()
    } as unknown as ActiveSession
    harness.attachSession.mockReturnValueOnce(replacement)
    await expect(harness.reconfigure()).resolves.toMatchObject({
      providerSessionId: 'provider-session'
    })
  })

  it('does not reuse a retained provider identity after the app Session is deleted', async () => {
    const harness = createHarness({
      attached: true,
      initialBackend: {
        ...backend,
        backendId: 'open-science-agent',
        framework: getAgentFramework('open-science-agent')
      }
    })
    const close = Promise.withResolvers<{ sessionId: string }>()
    harness.request.mockImplementationOnce(() => close.promise)

    const first = harness.reconfigure()
    const rejected = expect(first).rejects.toThrow('ACP Session close timed out.')
    await vi.waitFor(() => expect(harness.request).toHaveBeenCalledOnce())
    harness.fireTimeout()
    await rejected
    close.resolve({ sessionId: 'provider-session' })

    const deletion = harness.registry.beginDelete('stable-app-session')
    const target = harness.registry.lookup('stable-app-session')
    deletion.finish(target)
    await harness.reconfigure().catch(() => undefined)

    expect(
      harness.request.mock.calls.some(
        (call) =>
          call[0] === acp.methods.agent.session.resume &&
          (call[1] as { sessionId?: string } | undefined)?.sessionId === 'provider-session'
      )
    ).toBe(false)
  })

  it('uses the retained provider Session identity for an ordinary resume after a built-in close timeout', async () => {
    const harness = createHarness({
      attached: true,
      initialBackend: {
        ...backend,
        backendId: 'open-science-agent',
        framework: getAgentFramework('open-science-agent')
      }
    })
    const close = Promise.withResolvers<{ sessionId: string }>()
    harness.request.mockImplementationOnce(() => close.promise)

    const first = harness.reconfigure()
    const rejected = expect(first).rejects.toThrow('ACP Session close timed out.')
    await vi.waitFor(() => expect(harness.request).toHaveBeenCalledOnce())
    harness.fireTimeout()
    await rejected
    close.resolve({ sessionId: 'provider-session' })

    const replacement = {
      sessionId: 'provider-session',
      dispose: vi.fn()
    } as unknown as ActiveSession
    harness.attachSession.mockReturnValueOnce(replacement)
    await expect(harness.resume()).resolves.toMatchObject({
      sessionId: 'stable-app-session',
      providerSessionId: 'provider-session'
    })
    expect(harness.request.mock.calls.map((call) => call[0])).toEqual([
      acp.methods.agent.session.close,
      acp.methods.agent.session.resume
    ])
    expect(harness.request.mock.calls[1][1]).toMatchObject({ sessionId: 'provider-session' })
  })

  it('does not close an attached built-in Agent Session when resume is not advertised', async () => {
    const harness = createHarness({
      attached: true,
      supportsResume: false,
      initialBackend: {
        ...backend,
        backendId: 'open-science-agent',
        framework: getAgentFramework('open-science-agent')
      }
    })
    await harness.reconfigure().catch(() => undefined)

    expect(harness.request.mock.calls.map((call) => call[0])).not.toContain(
      acp.methods.agent.session.close
    )
    expect(harness.providerSession.dispose).toHaveBeenCalled()
  })

  it('revokes a closed built-in Agent attachment when the compatible resume fails', async () => {
    const harness = createHarness({
      attached: true,
      initialBackend: {
        ...backend,
        backendId: 'open-science-agent',
        framework: getAgentFramework('open-science-agent')
      }
    })
    harness.request.mockImplementation(async (method?: string) => {
      if (method === acp.methods.agent.session.resume) throw new Error('resume failed')
      return {}
    })

    await expect(harness.reconfigure()).rejects.toThrow('resume failed')

    expect(harness.request.mock.calls.map((call) => call[0])).toEqual([
      acp.methods.agent.session.close,
      acp.methods.agent.session.resume
    ])
    expect(harness.revokeSession).toHaveBeenCalledExactlyOnceWith('stable-app-session')
    expect(harness.registry.lookup('stable-app-session')?.attachment).toBeUndefined()
    expect(harness.providerSession.dispose).toHaveBeenCalled()
  })

  it('closes the newly resumed built-in Agent Session when reconfiguration setup fails', async () => {
    const harness = createHarness({
      attached: true,
      initialBackend: {
        ...backend,
        backendId: 'open-science-agent',
        framework: getAgentFramework('open-science-agent')
      },
      configureError: new Error('configuration failed')
    })

    await expect(harness.reconfigure()).rejects.toThrow('configuration failed')

    expect(harness.request.mock.calls.map((call) => call[0])).toEqual([
      acp.methods.agent.session.close,
      acp.methods.agent.session.resume,
      acp.methods.agent.session.close
    ])
    expect(harness.revokeSession).toHaveBeenCalledExactlyOnceWith('stable-app-session')
    expect(harness.registry.lookup('stable-app-session')?.attachment).toBeUndefined()
  })

  it('does not revoke capabilities of a successor attachment after a closed built-in Agent resume fails', async () => {
    const harness = createHarness({
      attached: true,
      initialBackend: {
        ...backend,
        backendId: 'open-science-agent',
        framework: getAgentFramework('open-science-agent')
      }
    })
    harness.request.mockImplementationOnce(async () => ({}))
    harness.request.mockImplementationOnce(async () => {
      harness.registry.invalidatePending()
      const successor = harness.registry.reserve({
        sessionIds: ['stable-app-session', harness.successorSession.sessionId],
        blockStartup: false
      })
      if (successor.collision) throw successor.collision
      harness.registry.publish(successor.reservation, 'stable-app-session', {
        session: harness.successorSession,
        cwd: '/successor-workspace',
        projectId: 'successor-project',
        frameworkId: 'open-science-agent',
        backendId: 'open-science-agent',
        permissionProfile
      })
      successor.reservation.release()
      throw new Error('resume failed')
    })

    await expect(harness.reconfigure()).rejects.toThrow()

    expect(harness.registry.lookup('stable-app-session')?.attachment?.session).toBe(
      harness.successorSession
    )
    expect(harness.revokeSession).not.toHaveBeenCalled()
    expect(harness.providerSession.dispose).toHaveBeenCalled()
  })

  it('retains the provider Session identity for a retry after a closed built-in Agent resume fails', async () => {
    const harness = createHarness({
      attached: true,
      initialBackend: {
        ...backend,
        backendId: 'open-science-agent',
        framework: getAgentFramework('open-science-agent')
      }
    })
    harness.request.mockImplementationOnce(async () => ({}))
    harness.request.mockImplementationOnce(async () => {
      throw new Error('resume failed')
    })

    await expect(harness.reconfigure()).rejects.toThrow('resume failed')

    const replacement = {
      sessionId: 'provider-session',
      dispose: vi.fn()
    } as unknown as ActiveSession
    harness.attachSession.mockReturnValueOnce(replacement)
    await expect(harness.reconfigure()).resolves.toMatchObject({
      sessionId: 'stable-app-session',
      providerSessionId: 'provider-session'
    })
    expect(harness.request.mock.calls.map((call) => call[0])).toEqual([
      acp.methods.agent.session.close,
      acp.methods.agent.session.resume,
      acp.methods.agent.session.resume
    ])
    expect(harness.request.mock.calls[2][1]).toMatchObject({ sessionId: 'provider-session' })
  })

  it('preserves the runtime capability policy on compatible provider resume', async () => {
    const harness = createHarness({ capabilityPolicy: SIDE_CHAT_SESSION_CAPABILITY_POLICY })

    await harness.resume()

    expect(harness.provision).toHaveBeenCalledWith(
      expect.objectContaining({ policy: SIDE_CHAT_SESSION_CAPABILITY_POLICY })
    )
  })

  it('refreshes an attached Session without entering provider startup', async () => {
    const harness = createHarness({ attached: true })

    const response = await harness.resume({
      cwd: '/moved-workspace',
      projectId: 'moved-project',
      specialistId: 'specialist-1',
      permissionProfile: 'full'
    })

    expect(response).toEqual({
      sessionId: 'stable-app-session',
      providerSessionId: 'provider-session',
      cwd: resolve('/moved-workspace'),
      frameworkId: 'claude-code',
      backendId: 'claude-code'
    })
    expect(harness.configurePermissionProfile).toHaveBeenCalledWith({
      backend: harness.backend,
      connection: harness.connection,
      session: harness.providerSession,
      cancellationSignal: expect.any(AbortSignal),
      permissionProfile: 'full'
    })
    expect(harness.registry.lookup('stable-app-session')?.aggregate.snapshot()).toMatchObject({
      cwd: resolve('/moved-workspace'),
      projectId: 'moved-project',
      specialistId: 'specialist-1',
      permissionProfile
    })
    expect(harness.registry.currentSessionId).toBe('stable-app-session')
    expect(harness.setLivePermissionProfile).toHaveBeenCalledWith(
      'stable-app-session',
      permissionProfile
    )
    expect(harness.order).toEqual(['configure permission', 'cwd callback', 'state callback'])
    expect(harness.request).not.toHaveBeenCalled()
    expect(harness.adopt).not.toHaveBeenCalled()
    expect(harness.setTimer).toHaveBeenCalledOnce()
    expect(harness.assertCurrentConnection).toHaveBeenCalledWith(harness.connection)
  })

  it('restores committed authority when an attached refresh rejects before timeout', async () => {
    const harness = createHarness({ attached: true })
    const previous = harness.registry
      .lookup('stable-app-session')!
      .aggregate.snapshot().permissionProfile!
    harness.configurePermissionProfile.mockRejectedValueOnce(new Error('mode rejected'))
    await expect(harness.resume({ permissionProfile: 'full' })).rejects.toThrow('mode rejected')
    expect(harness.invalidatePermissionProfile).toHaveBeenCalledWith('stable-app-session')
    expect(harness.setLivePermissionProfile).toHaveBeenCalledWith('stable-app-session', previous)
  })

  it('bounds an attached refresh without disconnecting its live provider or committing late metadata', async () => {
    const harness = createHarness({ attached: true })
    const attachment = harness.registry.lookup('stable-app-session')?.attachment
    const before = harness.registry.lookup('stable-app-session')?.aggregate.snapshot()
    let complete!: (value: SessionPermissionProfileState) => void
    harness.configurePermissionProfile.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          complete = resolve
        })
    )
    const pending = harness.resume({
      cwd: '/late-workspace',
      specialistId: 'late-specialist',
      permissionProfile: 'full'
    })
    await vi.waitFor(() => expect(harness.configurePermissionProfile).toHaveBeenCalledOnce())
    const rejected = expect(pending).rejects.toThrow(/timed out.*permission.*unknown/i)
    harness.fireTimeout()
    await rejected
    expect(harness.disconnectTimedOutConnection).not.toHaveBeenCalled()
    expect(harness.registry.lookup('stable-app-session')?.attachment).toBe(attachment)
    complete({ ...permissionProfile, selectedProfile: 'full' })
    await Promise.resolve()
    await Promise.resolve()
    expect(harness.registry.lookup('stable-app-session')?.aggregate.snapshot()).toEqual(before)
    expect(harness.setLivePermissionProfile).not.toHaveBeenCalled()
  })

  it('does not start permission configuration after an attached capability lookup times out', async () => {
    let complete!: (value: boolean) => void
    const lookup = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          complete = resolve
        })
    )
    const harness = createHarness({ attached: true, isWslSetupSession: lookup })
    const pending = harness.resume({ permissionProfile: 'full' })
    await vi.waitFor(() => expect(lookup).toHaveBeenCalledOnce())
    const rejected = expect(pending).rejects.toThrow(/No permission update was attempted/)
    harness.fireTimeout()
    await rejected
    complete(false)
    await Promise.resolve()
    await Promise.resolve()
    expect(harness.configurePermissionProfile).not.toHaveBeenCalled()
    expect(harness.disconnectTimedOutConnection).not.toHaveBeenCalled()
  })

  it('does not change an attached Codex Skill scope through a presentation-only resume', async () => {
    const harness = createHarness({
      attached: true,
      initialBackend: {
        ...codexResponsesBackend,
        session: {
          ...codexResponsesBackend.session,
          options: {
            openScienceSkillRuntime: {
              command: '/node',
              entryPath: '/main.js',
              root: '/codex',
              skillsDirectory: '/codex/skills'
            }
          }
        }
      }
    })
    await expect(harness.resume({ specialistId: 'regulation' })).rejects.toThrow(
      'Specialist switching'
    )
    expect(
      harness.registry.lookup('stable-app-session')?.aggregate.snapshot().specialistId
    ).toBeUndefined()
    expect(harness.configurePermissionProfile).not.toHaveBeenCalled()
  })

  it('does not update a successor attachment after permission configuration', async () => {
    const harness = createHarness({ attached: true })
    let markConfigureStarted!: () => void
    let finishConfigure!: () => void
    const configureStarted = new Promise<void>((resolve) => {
      markConfigureStarted = resolve
    })
    const configureGate = new Promise<void>((resolve) => {
      finishConfigure = resolve
    })
    harness.configurePermissionProfile.mockImplementationOnce(async () => {
      markConfigureStarted()
      await configureGate
      return { ...permissionProfile, selectedProfile: 'full' as const }
    })

    const resumed = harness.resume({
      cwd: '/stale-workspace',
      projectId: 'stale-project',
      specialistId: 'stale-specialist'
    })
    await configureStarted
    const oldAttachment = harness.registry.lookup('stable-app-session')?.attachment
    if (!oldAttachment) throw new Error('expected attached Session')
    harness.registry.detach(oldAttachment, 'connection')
    const successor = harness.registry.reserve({
      sessionIds: ['stable-app-session', harness.successorSession.sessionId],
      blockStartup: false
    })
    if (successor.collision) throw successor.collision
    harness.registry.publish(successor.reservation, 'stable-app-session', {
      session: harness.successorSession,
      cwd: '/successor-workspace',
      projectId: 'successor-project',
      frameworkId: 'claude-code',
      backendId: 'claude-code',
      permissionProfile
    })
    successor.reservation.release()
    harness.order.length = 0
    finishConfigure()

    await expect(resumed).rejects.toThrow('ACP session startup was superseded.')
    expect(harness.configurePermissionProfile).toHaveBeenCalledWith(
      expect.objectContaining({ permissionProfile: 'ask' })
    )
    expect(harness.registry.lookup('stable-app-session')?.aggregate.snapshot()).toMatchObject({
      cwd: '/successor-workspace',
      projectId: 'successor-project',
      specialistId: undefined,
      permissionProfile
    })
    expect(harness.registry.currentSessionId).toBe('stable-app-session')
    expect(harness.assertCurrentConnection).not.toHaveBeenCalled()
    expect(harness.order).toEqual([])
    expect(harness.registerSessionSpecialist).not.toHaveBeenCalled()
  })

  it('does not commit attached metadata when the connection is superseded', async () => {
    const harness = createHarness({ attached: true })
    const select = vi.spyOn(harness.registry, 'select')
    harness.configurePermissionProfile.mockResolvedValueOnce({
      ...permissionProfile,
      selectedProfile: 'full',
      effectiveProfile: 'full'
    })
    harness.assertCurrentConnection.mockImplementationOnce(() => {
      throw new Error('ACP session startup was superseded.')
    })

    await expect(
      harness.resume({ cwd: '/stale-workspace', projectId: 'stale-project' })
    ).rejects.toThrow('ACP session startup was superseded.')

    expect(harness.registry.lookup('stable-app-session')?.aggregate.snapshot()).toMatchObject({
      cwd: '/old-workspace',
      projectId: 'old-project',
      permissionProfile
    })
    expect(select).not.toHaveBeenCalled()
    expect(harness.order).not.toContain('cwd callback')
    expect(harness.order).not.toContain('state callback')
  })

  it('resumes and publishes a provider Session under its stable application id', async () => {
    const harness = createHarness()

    const response = await harness.resume()

    expect(response).toEqual({
      sessionId: 'stable-app-session',
      providerSessionId: 'provider-session',
      cwd: resolve('/workspace'),
      frameworkId: 'claude-code',
      backendId: 'claude-code'
    })
    expect(harness.registry.lookup('stable-app-session')?.attachment?.session).toBe(
      harness.providerSession
    )
    expect(harness.registry.resolveAppSessionId('provider-session')).toBe('stable-app-session')
    expect(harness.order).toEqual([
      'reserve identity',
      'connect',
      'extend identity',
      'capability provision',
      'session/resume',
      'sdk attach',
      'extend identity',
      'configure',
      'registry publish',
      'capability commit',
      'cwd callback',
      'event callback',
      'state callback'
    ])
  })

  it('times out a stalled reconnect and tears down its half-open connection', async () => {
    const harness = createHarness({
      ensureConnected: () => new Promise<ClientConnection>(() => undefined)
    })

    const resumed = harness.resume()
    harness.fireTimeout()

    await expect(resumed).rejects.toThrow('ACP session resume timed out.')
    expect(harness.disconnectTimedOutConnection).toHaveBeenCalledOnce()
    expect(harness.registry.isIdentityClaimed('stable-app-session')).toBe(false)
  })

  it.each([
    ['claude-code', backend, {}],
    ['opencode', opencodeBackend, {}],
    ['codex-response', codexResponsesBackend, {}],
    [
      'codex-bridge',
      { ...codexBridgeBackend, providerContinuityToken: 'bridge-token' },
      { providerContinuityToken: 'bridge-token' }
    ]
  ] as const)(
    'starts a fresh timeout budget and cancels the stalled %s provider resume request',
    async (_route, initialBackend, request) => {
      const harness = createHarness({ initialBackend })
      harness.request.mockImplementationOnce(() => new Promise<never>(() => undefined))

      const resumed = harness.resume({
        providerSessionId: '019fb8c8-6c66-7f22-9653-17b5b287dbbb',
        previousFrameworkId: initialBackend.framework.id,
        previousBackendId: initialBackend.backendId,
        ...request
      })
      await vi.waitFor(() => expect(harness.request).toHaveBeenCalledOnce())
      const requestOptions = harness.request.mock.calls[0]?.[2] as
        { cancellationSignal?: AbortSignal } | undefined
      expect(requestOptions?.cancellationSignal?.aborted).toBe(false)
      harness.fireTimeout()

      await expect(resumed).rejects.toThrow('ACP session resume timed out.')
      expect(requestOptions?.cancellationSignal?.aborted).toBe(true)
      expect(harness.setTimer).toHaveBeenCalledTimes(2)
      expect(harness.setTimer).toHaveBeenNthCalledWith(1, expect.any(Function), 60_000)
      expect(harness.setTimer).toHaveBeenNthCalledWith(2, expect.any(Function), 60_000)
      expect(harness.disconnectTimedOutConnection).toHaveBeenCalledOnce()
    }
  )

  it('discards a provider resume response that arrives after a preserved-connection timeout', async () => {
    const harness = createHarness({ invalidatePendingOnTimeout: false })
    const finishResume = Promise.withResolvers<{ sessionId: string }>()
    harness.request.mockImplementationOnce(() => finishResume.promise)

    const resumed = harness.resume({ providerSessionId: 'provider-session' })
    await vi.waitFor(() => expect(harness.request).toHaveBeenCalledOnce())
    harness.fireTimeout()
    await expect(resumed).rejects.toThrow('ACP session resume timed out.')

    finishResume.resolve({ sessionId: 'provider-session' })
    await vi.waitFor(() => expect(harness.providerSession.dispose).toHaveBeenCalledOnce())

    expect(harness.registry.lookup('stable-app-session')?.attachment).toBeUndefined()
    expect(harness.release).toHaveBeenCalledWith({ ownsStableIdentity: false })
  })

  it('renews only the matching provider resume inactivity budget', async () => {
    const harness = createHarness()
    const finishResume = Promise.withResolvers<{ sessionId: string }>()
    harness.request.mockImplementationOnce(() => finishResume.promise)

    const resumed = harness.resume({ providerSessionId: 'provider-session' })
    await vi.waitFor(() => expect(harness.request).toHaveBeenCalledOnce())
    expect(harness.setTimer).toHaveBeenCalledTimes(2)

    harness.observeProgress('unrelated-session')
    expect(harness.setTimer).toHaveBeenCalledTimes(2)

    harness.observeProgress('provider-session')
    expect(harness.setTimer).toHaveBeenCalledTimes(3)
    expect(harness.setTimer).toHaveBeenLastCalledWith(expect.any(Function), 60_000)

    finishResume.resolve({ sessionId: 'provider-session' })
    await expect(resumed).resolves.toMatchObject({ sessionId: 'stable-app-session' })
  })

  it('stops observing provider progress after resume settles', async () => {
    const harness = createHarness()

    await harness.resume({ providerSessionId: 'provider-session' })
    const timerCount = harness.setTimer.mock.calls.length
    const clearCount = harness.clearTimer.mock.calls.length

    harness.observeProgress('provider-session')

    expect(harness.setTimer).toHaveBeenCalledTimes(timerCount)
    expect(harness.clearTimer).toHaveBeenCalledTimes(clearCount)
  })

  it('transfers its reservation to fresh adoption when Resume Policy rejects the backend', async () => {
    const harness = createHarness()

    await expect(harness.resume({ previousFrameworkId: 'opencode' })).resolves.toMatchObject({
      sessionId: 'stable-app-session',
      contextReset: true
    })

    expect(harness.request).not.toHaveBeenCalled()
    expect(harness.adopt).toHaveBeenCalledOnce()
    expect(harness.identityClaimedAtAdoption()).toBe(true)
    expect(harness.registry.isIdentityClaimed('stable-app-session')).toBe(false)
  })

  it.each([
    ['claude-code', backend],
    ['opencode', opencodeBackend],
    ['codex-response', codexResponsesBackend],
    ['codex-bridge', codexBridgeBackend]
  ] as const)(
    'fresh-adopts %s when a durable Specialist binding is still pending',
    async (_route, initialBackend) => {
      const harness = createHarness({ initialBackend })

      await expect(
        harness.resume({
          specialistId: 'specialist-new',
          specialistBindingPending: true
        })
      ).resolves.toMatchObject({ contextReset: true })

      expect(harness.request).not.toHaveBeenCalled()
      expect(harness.adopt).toHaveBeenCalledOnce()
    }
  )

  it('passes an explicit pending Main binding to fresh adoption', async () => {
    const harness = createHarness()

    await harness.resume({ specialistBindingPending: true })

    expect(harness.adopt).toHaveBeenCalledWith(
      'stable-app-session',
      expect.objectContaining({
        specialistId: undefined,
        specialistBindingPending: true
      })
    )
  })

  it('releases only the failed Resume provision before adopting an unresumable session', async () => {
    const harness = createHarness({ resumeError: { code: -32002, message: 'Resource not found' } })

    await expect(harness.resume()).resolves.toMatchObject({ contextReset: true })

    expect(harness.release).toHaveBeenCalledWith({ ownsStableIdentity: true })
    expect(harness.order.indexOf('capability release')).toBeLessThan(
      harness.order.indexOf('adopt fresh')
    )
    expect(harness.adopt).toHaveBeenCalledOnce()
  })

  it('preserves a legacy Codex Responses Session after its adapter returns Unknown error', async () => {
    const harness = createHarness({
      initialBackend: codexResponsesBackend,
      resumeError: { code: -32603, message: 'Unknown error' }
    })

    await expect(
      harness.resume({
        sessionId: '019fb8c8-6c66-7f22-9653-17b5b287dbbb',
        previousFrameworkId: 'codex',
        previousBackendId: codexResponsesBackend.backendId
      })
    ).rejects.toMatchObject({ code: -32603 })

    expect(harness.request).toHaveBeenCalledOnce()
    expect(harness.release).toHaveBeenCalledWith({ ownsStableIdentity: true })
    expect(harness.adopt).not.toHaveBeenCalled()
  })

  it('preserves a persisted Codex Responses Session after its adapter returns Unknown error', async () => {
    const providerSessionId = '019fb8c8-6c66-7f22-9653-17b5b287dbbb'
    const harness = createHarness({
      initialBackend: codexResponsesBackend,
      resumeError: { code: -32603, message: 'Unknown error' }
    })

    await expect(
      harness.resume({
        providerSessionId,
        previousFrameworkId: 'codex',
        previousBackendId: codexResponsesBackend.backendId
      })
    ).rejects.toMatchObject({ code: -32603 })

    expect(harness.request).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ sessionId: providerSessionId }),
      expect.objectContaining({ cancellationSignal: expect.any(AbortSignal) })
    )
    expect(harness.release).toHaveBeenCalledWith({ ownsStableIdentity: true })
    expect(harness.adopt).not.toHaveBeenCalled()
  })

  it('preserves a persisted Codex Responses Compatibility Session after an opaque internal resume failure', async () => {
    const providerSessionId = '019fb8c8-6c66-7f22-9653-17b5b287dbbb'
    const harness = createHarness({
      initialBackend: codexResponsesCompatibilityBackend,
      resumeError: acp.RequestError.internalError()
    })

    await expect(
      harness.resume({
        providerSessionId,
        previousFrameworkId: 'codex',
        previousBackendId: codexResponsesCompatibilityBackend.backendId
      })
    ).rejects.toMatchObject({ code: -32603 })

    expect(harness.request).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ sessionId: providerSessionId }),
      expect.objectContaining({ cancellationSignal: expect.any(AbortSignal) })
    )
    expect(harness.release).toHaveBeenCalledWith({ ownsStableIdentity: true })
    expect(harness.adopt).not.toHaveBeenCalled()
  })

  it('fresh-adopts a forked Codex Session when its adapter reports missing rollout details', async () => {
    const forkedSessionId = '019fb8c8-6c66-7f22-9653-17b5b287dbbb'
    const harness = createHarness({
      initialBackend: {
        ...codexResponsesCompatibilityBackend,
        session: {
          ...codexResponsesCompatibilityBackend.session,
          options: {
            openScienceSkillRuntime: {
              command: '/node',
              entryPath: '/main.js',
              root: '/codex',
              skillsDirectory: '/codex/skills'
            }
          }
        }
      }
    })
    // The installed Codex adapter succeeds on close, then wraps the native missing-thread
    // diagnostic in data.details rather than the top-level ACP error message.
    harness.request.mockImplementation(async (method) => {
      if (method === acp.methods.agent.session.close) return {}
      throw acp.RequestError.internalError({
        details: `no rollout found for thread id ${forkedSessionId}`
      })
    })

    await expect(
      harness.resume({
        sessionId: forkedSessionId,
        previousFrameworkId: 'codex',
        previousBackendId: codexResponsesCompatibilityBackend.backendId
      })
    ).resolves.toMatchObject({ contextReset: true })

    expect(harness.request.mock.calls.map(([method]) => method)).toEqual([
      acp.methods.agent.session.close,
      acp.methods.agent.session.resume
    ])
    expect(harness.release).toHaveBeenCalledWith({ ownsStableIdentity: true })
    expect(harness.adopt).toHaveBeenCalledOnce()
  })

  it.each([
    ['Responses', codexResponsesBackend],
    ['Responses Compatibility', codexResponsesCompatibilityBackend]
  ] as const)(
    'preserves a persisted Codex %s Session after the ACP router returns empty error data',
    async (_route, initialBackend) => {
      const providerSessionId = '019fb8c8-6c66-7f22-9653-17b5b287dbbb'
      const harness = createHarness({
        initialBackend,
        resumeError: acp.RequestError.internalError({})
      })

      await expect(
        harness.resume({
          providerSessionId,
          previousFrameworkId: 'codex',
          previousBackendId: initialBackend.backendId
        })
      ).rejects.toMatchObject({ code: -32603 })

      expect(harness.request).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ sessionId: providerSessionId }),
        expect.objectContaining({ cancellationSignal: expect.any(AbortSignal) })
      )
      expect(harness.release).toHaveBeenCalledWith({ ownsStableIdentity: true })
      expect(harness.adopt).not.toHaveBeenCalled()
    }
  )

  it('preserves a legacy OpenCode Session after its adapter returns Unknown error', async () => {
    const harness = createHarness({
      initialBackend: opencodeBackend,
      resumeError: { code: -32603, message: 'Unknown error' }
    })

    await expect(
      harness.resume({
        sessionId: 'ses_03fed93d1ffe1uw7XFraUNPhun',
        previousFrameworkId: 'opencode',
        previousBackendId: opencodeBackend.backendId
      })
    ).rejects.toMatchObject({ code: -32603 })

    expect(harness.request).toHaveBeenCalledOnce()
    expect(harness.release).toHaveBeenCalledWith({ ownsStableIdentity: true })
    expect(harness.adopt).not.toHaveBeenCalled()
  })

  it('releases the provision when the SDK cannot attach the resumed Session', async () => {
    const failure = new Error('SDK attach failed')
    const harness = createHarness({ attachError: failure })

    await expect(harness.resume()).rejects.toBe(failure)

    expect(harness.release).toHaveBeenCalledWith({ ownsStableIdentity: true })
    expect(harness.registry.lookup('stable-app-session')).toBeUndefined()
    expect(harness.adopt).not.toHaveBeenCalled()
  })

  it('disposes the attached provider Session when its provider id collides', async () => {
    const collision = new Error('provider identity collision')
    const harness = createHarness({
      foreignIdentityCollision: (sessionIds) =>
        sessionIds.includes('provider-session') ? collision : undefined
    })

    await expect(harness.resume()).rejects.toBe(collision)

    expect(harness.providerSession.dispose).toHaveBeenCalledOnce()
    expect(harness.release).toHaveBeenCalledWith({ ownsStableIdentity: true })
    expect(harness.registry.lookup('stable-app-session')).toBeUndefined()
  })

  it('does not clean or overwrite a same-id successor after the Resume attempt is superseded', async () => {
    const harness = createHarness({
      invalidateDuringResume: true,
      resumeError: { code: -32002, message: 'Resource not found' }
    })

    await expect(harness.resume()).rejects.toThrow('ACP session startup was superseded.')

    expect(harness.release).toHaveBeenCalledTimes(1)
    expect(harness.release).toHaveBeenCalledWith({ ownsStableIdentity: false })
    expect(harness.adopt).not.toHaveBeenCalled()
    expect(harness.registry.lookup('stable-app-session')?.attachment?.session).toBe(
      harness.successorSession
    )
    expect(harness.successorSession.dispose).not.toHaveBeenCalled()
  })

  it('disposes the attached-but-unpublished Session when configuration fails', async () => {
    const failure = new Error('configuration failed')
    const harness = createHarness({ configureError: failure })

    await expect(harness.resume()).rejects.toBe(failure)

    expect(harness.providerSession.dispose).toHaveBeenCalledOnce()
    expect(harness.release).toHaveBeenCalledWith({ ownsStableIdentity: true })
    expect(harness.commit).not.toHaveBeenCalled()
    expect(harness.registry.lookup('stable-app-session')).toBeUndefined()
  })

  it('publishes ownership before fallible observers without rolling back their Session', async () => {
    const harness = createHarness({ observerError: new Error('observer failed') })

    await expect(harness.resume()).resolves.toMatchObject({ sessionId: 'stable-app-session' })

    expect(harness.registry.lookup('stable-app-session')?.attachment?.session).toBe(
      harness.providerSession
    )
    expect(harness.order.indexOf('registry publish')).toBeLessThan(
      harness.order.indexOf('capability commit')
    )
    expect(harness.order.indexOf('capability commit')).toBeLessThan(
      harness.order.indexOf('event callback')
    )
    expect(harness.order).toContain('state callback')
  })

  it('targets the persisted provider Session id instead of the stable application alias', async () => {
    const harness = createHarness()

    const response = await harness.resume({ providerSessionId: 'provider-session' })

    expect(harness.request.mock.calls[0]?.[1]).toMatchObject({
      sessionId: 'provider-session'
    })
    expect(response).toMatchObject({
      sessionId: 'stable-app-session',
      providerSessionId: 'provider-session'
    })
  })

  it('fresh-adopts when resume capability is not advertised', async () => {
    const harness = createHarness({ supportsResume: false })

    await expect(harness.resume()).resolves.toMatchObject({
      sessionId: 'stable-app-session',
      contextReset: true
    })

    expect(harness.request).not.toHaveBeenCalled()
    expect(harness.adopt).toHaveBeenCalledOnce()
    expect(harness.order).not.toContain('capability provision')
    expect(harness.registry.isIdentityClaimed('stable-app-session')).toBe(false)
  })

  it('appends the project Agent Context when resuming a compatible provider session', async () => {
    const harness = createHarness({
      initialBackend: {
        ...opencodeBackend,
        prompt: { systemPromptAppends: [], persistentSystemPrompt: 'Baked instructions.' }
      },
      projectAgentContext: 'Always cite DOIs.'
    })

    await harness.resume({
      previousFrameworkId: 'opencode',
      previousBackendId: opencodeBackend.backendId
    })

    expect(harness.sessionSetupAppends.at(-1)?.join('\n')).toContain('Always cite DOIs.')
    expect(harness.sessionSetupAppends.at(-1)?.join('\n')).toContain(
      '<open_science_project_agent_context>'
    )
    expect(harness.sessionSetupAppends.at(-1)?.join('\n')).toContain(
      '</open_science_project_agent_context>'
    )
    expect(
      harness.registry.lookup('stable-app-session')?.aggregate.snapshot().sessionSetupPromptPrefix
    ).toContain('Always cite DOIs.')
  })

  it('does not resume a provider Session when Project Agent Context resolution fails', async () => {
    const failure = new Error('database is locked')
    const harness = createHarness({ projectAgentContextError: failure })

    await expect(harness.resume()).rejects.toBe(failure)

    expect(harness.request).not.toHaveBeenCalled()
    expect(harness.release).toHaveBeenCalledWith({ ownsStableIdentity: true })
    expect(harness.registry.lookup('stable-app-session')).toBeUndefined()
  })

  it.each([
    ['opencode', opencodeBackend],
    ['codex-response', codexResponsesBackend],
    ['codex-bridge', codexBridgeBackend]
  ] as const)(
    'restores the %s Specialist identity without repeating persistent application guidance',
    async (route, initialBackend) => {
      const specialistIdentity = {
        append: '',
        prefix: '<open_science_specialist_identity>Specialist</open_science_specialist_identity>'
      }
      const continuityToken = route === 'codex-bridge' ? 'bridge-continuity' : undefined
      const harness = createHarness({
        initialBackend: {
          ...initialBackend,
          ...(continuityToken ? { providerContinuityToken: continuityToken } : {}),
          prompt: {
            systemPromptAppends: ['Application guidance already installed.'],
            persistentSystemPrompt: 'Baked persistent instructions.'
          }
        },
        specialistIdentity,
        specialistSkills: {
          kind: 'specialist',
          skillIds: ['research'],
          frameworkNames: ['Research'],
          missingSkillIds: []
        }
      })

      await harness.resume({
        previousFrameworkId: initialBackend.framework.id,
        previousBackendId: initialBackend.backendId,
        specialistId: 'specialist-1',
        ...(route === 'opencode'
          ? {}
          : { providerSessionId: '019fb8c8-6c66-7f22-9653-17b5b287dbbb' }),
        ...(continuityToken ? { providerContinuityToken: continuityToken } : {})
      })

      expect(harness.sessionSetupAppends.at(-1)).toEqual([])
      expect(harness.registry.lookup('stable-app-session')?.aggregate.snapshot()).toMatchObject({
        specialistId: 'specialist-1',
        specialistPrefix: specialistIdentity.prefix,
        sessionSetupPromptPrefix: undefined
      })
    }
  )

  it('restores the Claude Specialist append during compatible provider resume', async () => {
    const specialistIdentity = {
      append: '<open_science_specialist_identity>Specialist</open_science_specialist_identity>',
      prefix: ''
    }
    const harness = createHarness({ specialistIdentity })

    await harness.resume({
      previousFrameworkId: 'claude-code',
      previousBackendId: backend.backendId,
      specialistId: 'specialist-1'
    })

    expect(harness.sessionSetupAppends.at(-1)).toContain(specialistIdentity.append)
    expect(harness.registry.lookup('stable-app-session')?.aggregate.snapshot()).toMatchObject({
      specialistId: 'specialist-1',
      specialistPrefix: undefined
    })
  })

  it.each([
    { name: 'OpenCode', backend: opencodeBackend, providerSessionId: 'provider-session' },
    {
      name: 'Codex',
      backend: codexResponsesBackend,
      providerSessionId: '019fb8c8-6c66-7f22-9653-17b5b287dbbb'
    }
  ])(
    'reconciles a newer $name Specialist binding without replay or another resume',
    async ({ backend: turnPrefixBackend, providerSessionId }) => {
      const harness = createHarness({
        initialBackend: turnPrefixBackend,
        providerSessionId,
        specialistIdentity: (specialistId) => ({
          append: '',
          prefix:
            specialistId === 'new-specialist' ? 'New Specialist prefix' : 'Old Specialist prefix'
        })
      })
      const aggregate = harness.registry.ensureAffinity('stable-app-session').aggregate
      aggregate.setSpecialistId('old-specialist')
      aggregate.setSpecialistPrefix('Old Specialist prefix')
      const providerResume = Promise.withResolvers<{ sessionId: string }>()
      harness.request.mockImplementationOnce(() => providerResume.promise)

      const resumed = harness.resume({
        providerSessionId,
        previousFrameworkId: turnPrefixBackend.framework.id,
        previousBackendId: turnPrefixBackend.backendId
      })
      await vi.waitFor(() => expect(harness.request).toHaveBeenCalledOnce())
      aggregate.setSpecialistId('new-specialist')
      aggregate.setSpecialistPrefix('New Specialist prefix')
      providerResume.resolve({ sessionId: providerSessionId })

      await expect(resumed).resolves.toMatchObject({
        sessionId: 'stable-app-session',
        providerSessionId
      })
      expect(aggregate.snapshot()).toMatchObject({
        specialistId: 'new-specialist',
        specialistPrefix: 'New Specialist prefix'
      })
      expect(harness.request).toHaveBeenCalledOnce()
      expect(harness.attachSession).toHaveBeenCalledOnce()
      expect(harness.providerSession.dispose).not.toHaveBeenCalled()
    }
  )

  it('rejects a Codex resume that mounted an older Skill scope and retries with the current scope', async () => {
    const providerSessionId = '019fb8c8-6c66-7f22-9653-17b5b287dbbb'
    const initialBackend = {
      ...codexResponsesBackend,
      session: {
        ...codexResponsesBackend.session,
        options: {
          openScienceSkillRuntime: {
            command: '/node',
            entryPath: '/main.js',
            root: '/codex',
            skillsDirectory: '/codex/skills'
          }
        }
      }
    }
    const harness = createHarness({
      initialBackend,
      providerSessionId,
      specialistIdentity: { append: '', prefix: 'Regulation only' },
      specialistSkills: {
        kind: 'specialist',
        skillIds: ['regulation'],
        frameworkNames: ['mcp-regulation'],
        missingSkillIds: []
      }
    })
    const aggregate = harness.registry.ensureAffinity('stable-app-session').aggregate
    const pending = Promise.withResolvers<{ sessionId: string }>()
    harness.request.mockImplementationOnce(() => pending.promise)
    const request = {
      providerSessionId,
      previousFrameworkId: 'codex' as const,
      previousBackendId: initialBackend.backendId
    }
    const resumed = harness.resume(request)
    const rejected = expect(resumed).rejects.toThrow('ACP session startup was superseded.')
    await vi.waitFor(() => expect(harness.request).toHaveBeenCalledOnce())
    aggregate.setSpecialistId('regulation')
    pending.resolve({ sessionId: providerSessionId })
    await rejected
    expect(harness.registry.lookup('stable-app-session')?.attachment).toBeUndefined()
    expect(harness.providerSession.dispose).toHaveBeenCalledOnce()
    await harness.resume(request)
    expect(harness.request.mock.calls.at(-1)?.[1].mcpServers).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: 'skills',
          env: expect.arrayContaining([
            { name: 'OPEN_SCIENCE_SKILL_RUNTIME_ALLOWED_NAMES', value: '["mcp-regulation"]' }
          ])
        })
      ])
    )
  })

  it('rechecks the Specialist binding after an asynchronous projection refresh', async () => {
    diagnosticLogs.info.mockClear()
    const delayedIdentity = Promise.withResolvers<{ append: string; prefix: string }>()
    const specialistIdentity = vi.fn(async (specialistId: string) => {
      if (specialistId === 'new-specialist') return delayedIdentity.promise
      return { append: '', prefix: `${specialistId} prefix` }
    })
    const harness = createHarness({
      initialBackend: opencodeBackend,
      specialistIdentity
    })
    const aggregate = harness.registry.ensureAffinity('stable-app-session').aggregate
    aggregate.setSpecialistId('old-specialist')
    const providerResume = Promise.withResolvers<{ sessionId: string }>()
    harness.request.mockImplementationOnce(() => providerResume.promise)

    const resumed = harness.resume({
      specialistId: 'old-specialist',
      previousFrameworkId: 'opencode',
      previousBackendId: opencodeBackend.backendId
    })
    await vi.waitFor(() => expect(harness.request).toHaveBeenCalledOnce())
    aggregate.setSpecialistId('new-specialist')
    providerResume.resolve({ sessionId: 'provider-session' })
    await vi.waitFor(() =>
      expect(specialistIdentity).toHaveBeenCalledWith('new-specialist', 'opencode')
    )
    aggregate.setSpecialistId('newest-specialist')
    delayedIdentity.resolve({ append: '', prefix: 'new-specialist prefix' })

    await expect(resumed).resolves.toMatchObject({ sessionId: 'stable-app-session' })
    expect(aggregate.snapshot()).toMatchObject({
      specialistId: 'newest-specialist',
      specialistPrefix: 'newest-specialist prefix'
    })
    expect(harness.request).toHaveBeenCalledOnce()
    expect(harness.attachSession).toHaveBeenCalledOnce()
    expect(harness.providerSession.dispose).not.toHaveBeenCalled()
    expect(diagnosticLogs.info).toHaveBeenCalledWith(
      'bound specialist resolution started',
      expect.objectContaining({ specialistId: 'newest-specialist', bindingSource: 'registry' })
    )
  })

  it('fails closed before provider resume when a bound Specialist is unavailable', async () => {
    const harness = createHarness({
      initialBackend: opencodeBackend,
      specialistIdentity: null
    })

    await expect(
      harness.resume({
        previousFrameworkId: 'opencode',
        previousBackendId: opencodeBackend.backendId,
        specialistId: 'missing-specialist'
      })
    ).rejects.toThrow('The bound specialist is unavailable.')

    expect(harness.request).not.toHaveBeenCalled()
    expect(harness.release).toHaveBeenCalledWith({ ownsStableIdentity: true })
    expect(diagnosticLogs.warn).toHaveBeenCalledWith(
      'bound specialist identity resolution failed',
      expect.objectContaining({
        sessionId: 'stable-app-session',
        specialistId: 'missing-specialist',
        frameworkId: 'opencode',
        operation: 'specialist-resolution',
        mode: 'resume',
        phase: 'identity',
        reason: 'unavailable'
      })
    )
  })

  it('records a thrown identity resolver category without leaking its payload', async () => {
    diagnosticLogs.warn.mockClear()
    const harness = createHarness({
      initialBackend: opencodeBackend,
      specialistIdentity: async () => {
        throw Object.assign(new Error('PRIVATE_SPECIALIST_PROMPT'), { code: 'EACCES' })
      }
    })
    await expect(
      harness.resume({
        previousFrameworkId: 'opencode',
        previousBackendId: opencodeBackend.backendId,
        specialistId: 'specialist-1'
      })
    ).rejects.toThrow('The bound specialist is unavailable.')
    expect(diagnosticLogs.warn).toHaveBeenCalledWith(
      'bound specialist identity resolution failed',
      expect.objectContaining({
        reason: 'resolver-threw',
        errorCategory: 'permission',
        sessionId: 'stable-app-session'
      })
    )
    expect(JSON.stringify(diagnosticLogs.warn.mock.calls)).not.toContain(
      'PRIVATE_SPECIALIST_PROMPT'
    )
    expect(harness.request).not.toHaveBeenCalled()
  })

  it('replays configuration against a live effort change before publication', async () => {
    const nextBackend: AcpBackendGenerationView = {
      ...backend,
      session: { ...backend.session, effort: 'high' }
    }
    const harness = createHarness({ backendAfterFirstConfigure: nextBackend })

    await harness.resume()

    expect(harness.configure).toHaveBeenCalledTimes(2)
    expect(harness.registry.lookup('stable-app-session')?.aggregate.snapshot().appliedModel).toBe(
      'high'
    )
  })

  it('rebuilds the Specialist projection for a live backend change before publication', async () => {
    const nextBackend: AcpBackendGenerationView = {
      ...opencodeBackend,
      session: { ...opencodeBackend.session, effort: 'high' }
    }
    const specialistIdentity = vi.fn(async (_specialistId: string, frameworkId: string) => ({
      append: `${frameworkId} append`,
      prefix: `${frameworkId} prefix`
    }))
    const harness = createHarness({
      backendAfterFirstConfigure: nextBackend,
      specialistIdentity
    })

    await harness.resume({ specialistId: 'specialist-1' })

    expect(specialistIdentity).toHaveBeenCalledWith('specialist-1', 'claude-code')
    expect(specialistIdentity).toHaveBeenCalledWith('specialist-1', 'opencode')
    expect(harness.registry.lookup('stable-app-session')?.aggregate.snapshot()).toMatchObject({
      frameworkId: 'opencode',
      specialistId: 'specialist-1',
      specialistPrefix: 'opencode prefix'
    })
  })
})

it.each([
  { savedProvider: 'openai', hasExternalRoute: false, recoverableTransport: 'auto' },
  { savedProvider: 'openai', hasExternalRoute: true, recoverableTransport: undefined },
  { savedProvider: 'imported-route', hasExternalRoute: false, recoverableTransport: undefined }
])(
  'returns an explicit recovery for the applicable Codex subscription only: %j',
  async ({ savedProvider, hasExternalRoute, recoverableTransport }) => {
    const thread = '019fb8c8-6c66-7f22-9653-17b5b287dbbb'
    const currentProvider = 'open-science-chatgpt-https'
    const harness = createHarness({
      initialBackend: {
        ...codexResponsesBackend,
        providerId: 'builtin-codex-subscription',
        codexConnection: { hasExternalRoute, configuredTransport: 'https' }
      },
      providerSessionId: thread,
      resumeError: {
        code: -32603,
        message: 'Internal error',
        data: {
          details: `This chat uses ${savedProvider}, but your current provider is ${currentProvider}. Switch to ${savedProvider} to continue.`
        }
      }
    })

    await expect(
      harness.resume({
        sessionId: thread,
        providerSessionId: thread,
        previousFrameworkId: 'codex',
        previousBackendId: codexResponsesBackend.backendId
      })
    ).rejects.toMatchObject({
      code: 'CODEX_SESSION_PROVIDER_MISMATCH',
      parameters: {
        savedProvider,
        currentProvider,
        ...(recoverableTransport ? { recoverableTransport } : {})
      }
    })
    expect(harness.adopt).not.toHaveBeenCalled()
  }
)
