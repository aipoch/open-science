import * as codeBuddyProfile from './codebuddy-profile'
import { codeBuddyAccounts } from '../../shared/codebuddy-subscription'
import { ProviderRuntimeProjectionOwner } from './provider-runtime-projection'
import { CODEX_BRIDGE_MODEL } from '../agent-framework/codex'
import { releaseResolvedAgentBackendLeases } from '../agent-framework'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { describe, expect, it, vi } from 'vitest'

import { SideChatRuntimeOwner } from '../side-chat/runtime-owner'
import { SideChatRelayOwner } from '../acp/side-chat-relay-owner'
import type { ResolvedAgentBackend } from '../agent-framework'

import { SETTINGS_FILE_VERSION } from '../../shared/settings-runtime'
import type { AgentConfigFile, AgentFrameworkId } from '../agent-framework'
import { opencodeTransportProviderId } from '../agent-framework/opencode'
import { SKILL_IMPORT_SYSTEM_PROMPT_APPEND } from '../skills/mcp-server'
import { OPEN_SCIENCE_SKILL_RUNTIME_SESSION_OPTION } from '../skills/runtime-mcp-server'
import { buildTeamProviderRecord } from './team-provider'
import type { ResolvedProvider } from './provider-env'
import type { ProviderRuntimeTarget, RuntimeProviderModelSelection } from './provider-accounts'
import type { StoredProvider, StoredSettings } from './types'
import {
  AgentBackendResolver,
  type AgentBackendConnectorPort,
  type AgentBackendProviderPort,
  type AgentBackendResolverOptions,
  type AgentBackendRuntimePort
} from './backend-resolver'

type ResponsesToChatCompletionsBridgeFactory = NonNullable<
  AgentBackendResolverOptions['createResponsesToChatCompletionsBridge']
>
type ResponsesToChatCompletionsBridgeDouble = ReturnType<ResponsesToChatCompletionsBridgeFactory>
type NativeResponsesProxyFactory = NonNullable<
  AgentBackendResolverOptions['createNativeResponsesProxy']
>
type NativeResponsesProxyDouble = ReturnType<NativeResponsesProxyFactory>
type MessagesBridgeFactory = NonNullable<AgentBackendResolverOptions['createMessagesBridge']>
type MessagesBridgeDouble = ReturnType<MessagesBridgeFactory>
type ProtocolForwardingBridgeFactory = NonNullable<
  AgentBackendResolverOptions['createProtocolForwardingBridge']
>
type ProtocolForwardingBridgeDouble = ReturnType<ProtocolForwardingBridgeFactory>
type ResolveRuntimeTarget = AgentBackendProviderPort['resolveRuntimeTarget']
type ResolveRuntimeModelCatalog = AgentBackendProviderPort['resolveRuntimeModelCatalog']
type TargetOverride = Omit<Partial<ProviderRuntimeTarget>, 'provider'> & {
  provider?: Partial<ResolvedProvider>
}

const makeStoredProvider = (
  id: string,
  model = `${id}-default`,
  keyRef = `${id}-key-ref`
): StoredProvider => ({
  id,
  type: 'custom',
  name: id,
  apiEndpoints: ['messages', 'chat-completions', 'responses'],
  baseUrl: 'https://gateway.example/v1',
  model,
  keyRef
})

const makeSettings = (overrides: Partial<StoredSettings> = {}): StoredSettings => {
  const provider = makeStoredProvider('provider-a', 'model-a')
  return {
    version: SETTINGS_FILE_VERSION,
    providers: [provider],
    activeProviderId: provider.id,
    activeModel: provider.model,
    agentFrameworkId: 'claude-code',
    reasoningEffort: 'high',
    ...overrides
  }
}

const effectiveModelFor = (
  provider: StoredProvider,
  selection: RuntimeProviderModelSelection
): string => {
  if (selection.kind === 'required') return selection.model
  if (selection.kind === 'configured' && selection.requestedModel) {
    return selection.requestedModel
  }
  return provider.model ?? 'provider-default-model'
}

const makeResponsesToChatCompletionsBridgeDouble = (
  options: {
    startError?: Error
    closeError?: Error
  } = {}
): ResponsesToChatCompletionsBridgeDouble => ({
  start: vi.fn(async () => {
    if (options.startError) throw options.startError
    return { baseUrl: 'http://127.0.0.1:41001/v1', token: 'bridge-token' }
  }),
  close: vi.fn(async () => {
    if (options.closeError) throw options.closeError
  }),
  selectSkills: vi.fn(async () => []),
  registerReviewerSession: vi.fn(),
  unregisterReviewerSession: vi.fn(() => false),
  registerToolLessSession: vi.fn(),
  unregisterToolLessSession: vi.fn(() => false),
  registerHostMessageSession: vi.fn(),
  unregisterHostMessageSession: vi.fn(() => false),
  setTarget: vi.fn(),
  setReasoningEffort: vi.fn(),
  setModelTarget: vi.fn()
})

const makeNativeResponsesProxyDouble = (
  options: {
    startError?: Error
    closeError?: Error
  } = {}
): NativeResponsesProxyDouble => ({
  start: vi.fn(async () => {
    if (options.startError) throw options.startError
    return {
      baseUrl: 'http://127.0.0.1:41002/v1',
      token: 'proxy-token',
      kind: 'responses-compatibility' as const
    }
  }),
  close: vi.fn(async () => {
    if (options.closeError) throw options.closeError
  }),
  selectSkills: vi.fn(async () => []),
  registerReviewerSession: vi.fn(),
  unregisterReviewerSession: vi.fn(() => false),
  registerToolLessSession: vi.fn(),
  unregisterToolLessSession: vi.fn(() => false),
  registerHostMessageSession: vi.fn(),
  unregisterHostMessageSession: vi.fn(() => false),
  setTarget: vi.fn(),
  setModelTarget: vi.fn()
})

const makeMessagesBridgeDouble = (): MessagesBridgeDouble => ({
  start: vi.fn(async () => ({
    baseUrl: 'http://127.0.0.1:41003',
    token: 'anthropic-bridge-token'
  })),
  close: vi.fn(async () => undefined),
  setTarget: vi.fn(() => true),
  clearErrorReplay: vi.fn()
})

const makeProtocolForwardingBridgeDouble = (index: number): ProtocolForwardingBridgeDouble => ({
  start: vi.fn(async () => ({
    baseUrl: `http://127.0.0.1:${42000 + index}`,
    token: `openai-bridge-token-${index}`
  })),
  close: vi.fn(async () => undefined),
  setTarget: vi.fn(() => true),
  clearErrorReplay: vi.fn()
})

type HarnessOptions = {
  storageRoot?: string
  skillRuntimeMcpEntryPath?: string
  settings?: StoredSettings
  frameworkOverride?: string
  connectorIds?: string[]
  connectorSkillNames?: string[]
  materializedConnectorSkillNames?: string[]
  rejectRequiredModels?: ReadonlySet<string>
  targetOverride?: (
    provider: StoredProvider,
    selection: RuntimeProviderModelSelection,
    frameworkId: AgentFrameworkId
  ) => TargetOverride
  responsesToChatCompletionsBridgeBuilder?: (
    index: number
  ) => ResponsesToChatCompletionsBridgeDouble
  nativeResponsesProxyBuilder?: (index: number) => NativeResponsesProxyDouble
  messagesBridgeBuilder?: (index: number) => MessagesBridgeDouble
  protocolForwardingBridgeBuilder?: (index: number) => ProtocolForwardingBridgeDouble
  nextGenerationId?: () => string
  getXaiOAuthAccessToken?: (forceRefresh?: boolean) => Promise<string>
}

// The inferred return preserves each Vitest mock's concrete call signature for assertions below.
// eslint-disable-next-line @typescript-eslint/explicit-function-return-type
const makeHarness = (options: HarnessOptions = {}) => {
  let currentSettings = options.settings ?? makeSettings()
  const readSettings = vi.fn(async () => currentSettings)
  const readFrameworkOverride = vi.fn(() => options.frameworkOverride)
  const ensureCodexSubscriptionHome = vi.fn(async () => undefined)
  const nextGenerationId = vi.fn(options.nextGenerationId ?? (() => 'generation'))

  const resolveRuntimeTarget = vi.fn(
    (
      storedProvider: Parameters<ResolveRuntimeTarget>[0],
      selection: Parameters<ResolveRuntimeTarget>[1],
      framework: Parameters<ResolveRuntimeTarget>[2]
    ): ProviderRuntimeTarget => {
      if (selection.kind === 'required' && options.rejectRequiredModels?.has(selection.model)) {
        throw new Error(`required model unavailable: ${selection.model}`)
      }

      const effectiveModel = effectiveModelFor(storedProvider, selection)
      const provider: ResolvedProvider = {
        type: storedProvider.type,
        baseUrl: storedProvider.baseUrl ?? 'https://gateway.example/v1',
        chatCompletionsBaseUrl: storedProvider.baseUrl ?? 'https://gateway.example/v1',
        model: effectiveModel,
        contextWindow: 128_000,
        apiEndpoints: ['messages', 'chat-completions', 'responses'],
        ...(storedProvider.keyRef ? { key: `plain:${storedProvider.keyRef}` } : {})
      }
      const override = options.targetOverride?.(storedProvider, selection, framework.id)
      const { provider: providerOverride, ...targetOverride } = override ?? {}
      return {
        providerId: storedProvider.id,
        providerType: storedProvider.type,
        effectiveModel,
        apiEndpoints: ['messages', 'chat-completions', 'responses'],
        provider: { ...provider, ...providerOverride },
        reasoningEffortProfile: {
          supported: true,
          slots: ['low', 'medium', 'high', 'xhigh', 'max']
        },
        frameworkCompatible: true,
        modelBridgeSupported: true,
        needsChatResponsesToChatCompletionsBridge: false,
        needsNativeResponsesCompatibility: false,
        ...targetOverride
      }
    }
  )
  const resolveRuntimeReasoningEffortProfile = vi.fn(() => ({
    supported: true as const,
    slots: ['low', 'medium', 'high', 'xhigh', 'max'] as const
  }))
  const resolveRuntimeModelCatalog = vi.fn(
    (
      storedProvider: Parameters<ResolveRuntimeModelCatalog>[0],
      framework: Parameters<ResolveRuntimeModelCatalog>[1]
    ): ProviderRuntimeTarget[] => {
      void storedProvider
      void framework
      return []
    }
  )
  const providers: AgentBackendProviderPort = {
    resolveRuntimeTarget,
    resolveRuntimeModelCatalog,
    resolveRuntimeReasoningEffortProfile
  }

  const runtime = {
    resolveClaudeExecutable: vi.fn(async () => '/runtime/claude'),
    resolvePiExecutable: vi.fn(async () => '/runtime/pi'),
    resolveOpencodeExecutable: vi.fn(async () => '/runtime/opencode'),
    supportsOpenCodeDesktop: vi.fn(async () => false),
    probeOpencodeVersion: vi.fn(async () => '1.19.4'),
    resolveCodeBuddyExecutable: vi.fn(async () => '/runtime/codebuddy'),
    resolveCodexExecutable: vi.fn(async () => '/runtime/codex-acp'),
    probeCodexNativeVersion: vi.fn(async () => '0.144.6'),
    provisionClaudeRuntimeConfig: vi.fn(async () => ({
      privateProfileDir: '/storage/claude-private',
      mainAllowedNames:
        options.connectorSkillNames ?? (options.connectorIds ?? []).map((id) => `mcp-${id}`),
      settingsPath: '/storage/claude-private/settings.json',
      privateSettings: {
        disableBundledSkills: true,
        permissions: { deny: ['Read(//storage/claude-private/**)'] }
      },
      skillProjection: {
        root: '/storage/runtime-support/agent-skills/claude/v1/revision-1',
        revision: 'revision-1'
      }
    })),
    prepareAgentSkillDiscovery: vi.fn(async () => {
      const names =
        options.materializedConnectorSkillNames ??
        options.connectorSkillNames ??
        (options.connectorIds ?? []).map((id) => `mcp-${id}`)
      return {
        connectorSkillNames: names,
        allowedNames: names,
        mainAllowedNames: names,
        allowedPaths: [] as string[]
      }
    }),
    materializeAgentConfigFiles: vi.fn(async (files?: AgentConfigFile[]) => {
      void files
    }),
    reserveOpenCodeUsagePort: vi.fn(async () => 42_424),
    resolveCodexProxyEnvironment: vi.fn(async () => undefined)
  } satisfies AgentBackendRuntimePort
  const connectors = {
    connectorSkillNames: vi.fn(
      () => options.connectorSkillNames ?? (options.connectorIds ?? []).map((id) => `mcp-${id}`)
    )
  } satisfies AgentBackendConnectorPort

  const responsesToChatCompletionsBridges: ResponsesToChatCompletionsBridgeDouble[] = []
  const createResponsesToChatCompletionsBridge = vi.fn(
    (): ResponsesToChatCompletionsBridgeDouble => {
      const bridge =
        options.responsesToChatCompletionsBridgeBuilder?.(
          responsesToChatCompletionsBridges.length
        ) ?? makeResponsesToChatCompletionsBridgeDouble()
      responsesToChatCompletionsBridges.push(bridge)
      return bridge
    }
  )
  const nativeResponsesProxies: NativeResponsesProxyDouble[] = []
  const createNativeResponsesProxy = vi.fn((): NativeResponsesProxyDouble => {
    const proxy =
      options.nativeResponsesProxyBuilder?.(nativeResponsesProxies.length) ??
      makeNativeResponsesProxyDouble()
    nativeResponsesProxies.push(proxy)
    return proxy
  })
  const messagesBridges: MessagesBridgeDouble[] = []
  const createMessagesBridge = vi.fn((): MessagesBridgeDouble => {
    const bridge =
      options.messagesBridgeBuilder?.(messagesBridges.length) ?? makeMessagesBridgeDouble()
    messagesBridges.push(bridge)
    return bridge
  })
  const protocolForwardingBridges: ProtocolForwardingBridgeDouble[] = []
  const createProtocolForwardingBridge = vi.fn((): ProtocolForwardingBridgeDouble => {
    const bridge =
      options.protocolForwardingBridgeBuilder?.(protocolForwardingBridges.length) ??
      makeProtocolForwardingBridgeDouble(protocolForwardingBridges.length)
    protocolForwardingBridges.push(bridge)
    return bridge
  })

  const resolver = new AgentBackendResolver({
    readSettings,
    providers,
    runtime,
    connectors,
    storageRoot: options.storageRoot ?? '/storage',
    userClaudeDir: '/user/.claude',
    skillRuntimeMcpEntryPath: options.skillRuntimeMcpEntryPath ?? '/app/main.js',
    readFrameworkOverride,
    createResponsesToChatCompletionsBridge,
    createNativeResponsesProxy,
    createMessagesBridge,
    createProtocolForwardingBridge,
    ensureCodexSubscriptionHome,
    nextGenerationId,
    ...(options.getXaiOAuthAccessToken
      ? { getXaiOAuthAccessToken: options.getXaiOAuthAccessToken }
      : {})
  })

  return {
    resolver,
    readSettings,
    readFrameworkOverride,
    ensureCodexSubscriptionHome,
    nextGenerationId,
    resolveRuntimeTarget,
    resolveRuntimeModelCatalog,
    resolveRuntimeReasoningEffortProfile,
    runtime,
    connectors,
    createResponsesToChatCompletionsBridge,
    createNativeResponsesProxy,
    createMessagesBridge,
    createProtocolForwardingBridge,
    responsesToChatCompletionsBridges,
    nativeResponsesProxies,
    messagesBridges,
    protocolForwardingBridges,
    getSettings: () => currentSettings,
    setSettings: (settings: StoredSettings) => {
      currentSettings = settings
    }
  }
}

const expectRuntimeNotStarted = (runtime: ReturnType<typeof makeHarness>['runtime']): void => {
  expect(runtime.resolveClaudeExecutable).not.toHaveBeenCalled()
  expect(runtime.resolveOpencodeExecutable).not.toHaveBeenCalled()
  expect(runtime.resolveCodexExecutable).not.toHaveBeenCalled()
  expect(runtime.probeCodexNativeVersion).not.toHaveBeenCalled()
  expect(runtime.provisionClaudeRuntimeConfig).not.toHaveBeenCalled()
  expect(runtime.prepareAgentSkillDiscovery).not.toHaveBeenCalled()
  expect(runtime.materializeAgentConfigFiles).not.toHaveBeenCalled()
  expect(runtime.reserveOpenCodeUsagePort).not.toHaveBeenCalled()
  expect(runtime.resolveCodexProxyEnvironment).not.toHaveBeenCalled()
}

describe('AgentBackendResolver construction and selection', () => {
  it.each([
    ['claude-code', 'messages', 'https://gateway.example', 'claude-anthropic'],
    ['opencode', 'messages', 'https://gateway.example', 'opencode-anthropic'],
    ['opencode', 'chat-completions', 'https://gateway.example', 'opencode-openai'],
    ['codex', 'responses', 'https://api.openai.com', 'codex-responses'],
    ['codex', 'responses', 'https://gateway.example', 'codex-responses-compatibility'],
    ['codex', 'chat-completions', 'https://gateway.example', 'codex-bridge'],
    ['codebuddy', 'chat-completions', 'https://gateway.example', 'codebuddy-openai'],
    ['pi', 'messages', 'https://gateway.example', 'pi'],
    ['open-science-agent', 'messages', 'https://gateway.example', 'open-science-agent']
  ] as const)(
    'resolves an unpublished draft through %s / %s at %s',
    async (frameworkId, endpoint, baseUrl, route) => {
      const root = await mkdtemp(join(tmpdir(), 'validation-backend-'))
      const settings = makeSettings({ agentFrameworkId: frameworkId })
      const harness = makeHarness({ settings })
      const original = JSON.stringify(settings)
      let resolved: ResolvedAgentBackend | undefined
      try {
        resolved = await harness.resolver.resolveValidationTarget(
          {
            type: 'custom',
            model: 'gpt-5.4',
            baseUrl,
            apiEndpoints: [endpoint],
            key: 'draft-secret'
          },
          settings,
          root
        )
        expect(resolved.modelRoute).toBe(route)
        expect(resolved.providerId).toBe('validation')
        expect(resolved.contextUsageModel).toBe('gpt-5.4')
        expect(JSON.stringify(settings)).toBe(original)
        expect(harness.readSettings).not.toHaveBeenCalled()
        expect(harness.runtime.provisionClaudeRuntimeConfig).not.toHaveBeenCalled()
        expect(harness.runtime.prepareAgentSkillDiscovery).not.toHaveBeenCalled()
        for (const [files] of harness.runtime.materializeAgentConfigFiles.mock.calls)
          for (const file of files ?? []) expect(file.path.startsWith(root)).toBe(true)
        if (frameworkId === 'claude-code')
          expect(resolved.env.CLAUDE_CONFIG_DIR.startsWith(root)).toBe(true)
      } finally {
        if (resolved) await releaseResolvedAgentBackendLeases(resolved)
        await rm(root, { recursive: true, force: true })
      }
    }
  )

  it('validates a Codex subscription with its app-owned account and exact model', async () => {
    const root = await mkdtemp(join(tmpdir(), 'subscription-validation-'))
    const settings = makeSettings({ agentFrameworkId: 'codex' })
    const harness = makeHarness({ settings, storageRoot: join(root, 'profile') })
    let resolved: ResolvedAgentBackend | undefined
    try {
      resolved = await harness.resolver.resolveValidationTarget(
        {
          type: 'codex-isolated',
          codexAuthMode: 'imported',
          model: 'gpt-5.4',
          apiEndpoints: ['responses']
        },
        settings,
        join(root, 'probe')
      )
      expect(resolved.providerId).toBe('builtin-codex-subscription')
      expect(resolved.contextUsageModel).toBe('gpt-5.4')
      expect(resolved.env.CODEX_HOME).toBe(join(root, 'profile', 'codex-subscription'))
      expect(harness.runtime.prepareAgentSkillDiscovery).not.toHaveBeenCalled()
      expect(harness.readSettings).not.toHaveBeenCalled()
    } finally {
      if (resolved) await releaseResolvedAgentBackendLeases(resolved)
      await rm(root, { recursive: true, force: true })
    }
  })

  it.each(['internal', 'external'] as const)(
    'validates the explicitly selected shared CodeBuddy site %s',
    async (site) => {
      const root = await mkdtemp(join(tmpdir(), 'subscription-validation-'))
      const siteCheck = vi
        .spyOn(codeBuddyProfile, 'sharedCodeBuddySiteMatches')
        .mockReturnValue(true)
      const settings = makeSettings({ agentFrameworkId: 'codebuddy' })
      const harness = makeHarness({ settings, storageRoot: root })
      let resolved: ResolvedAgentBackend | undefined
      try {
        resolved = await harness.resolver.resolveValidationTarget(
          {
            type: 'codebuddy-subscription',
            codeBuddyAuthMode: 'shared',
            codeBuddySite: site,
            model: 'glm-4.7',
            apiEndpoints: ['chat-completions']
          },
          settings,
          join(root, 'probe')
        )
        expect(resolved.providerId).toBe(codeBuddyAccounts[site].id)
        expect(resolved.contextUsageModel).toBe('glm-4.7')
        expect(harness.runtime.prepareAgentSkillDiscovery).not.toHaveBeenCalled()
      } finally {
        siteCheck.mockRestore()
        if (resolved) await releaseResolvedAgentBackendLeases(resolved)
        await rm(root, { recursive: true, force: true })
      }
    }
  )

  it('constructs without side effects and captures a secret-free framework selection', async () => {
    const harness = makeHarness({
      settings: makeSettings({ agentFrameworkId: 'codex' })
    })

    expect(harness.readSettings).not.toHaveBeenCalled()
    expect(harness.readFrameworkOverride).not.toHaveBeenCalled()
    expect(harness.resolveRuntimeTarget).not.toHaveBeenCalled()
    expect(harness.resolveRuntimeReasoningEffortProfile).not.toHaveBeenCalled()
    expect(harness.connectors.connectorSkillNames).not.toHaveBeenCalled()
    expect(harness.createResponsesToChatCompletionsBridge).not.toHaveBeenCalled()
    expect(harness.createNativeResponsesProxy).not.toHaveBeenCalled()
    expect(harness.createMessagesBridge).not.toHaveBeenCalled()
    expect(harness.ensureCodexSubscriptionHome).not.toHaveBeenCalled()
    expect(harness.nextGenerationId).not.toHaveBeenCalled()
    expectRuntimeNotStarted(harness.runtime)

    const selection = await harness.resolver.captureConfiguredSelection()

    expect(selection).toEqual({ frameworkId: 'codex' })
    expect(Object.keys(selection)).toEqual(['frameworkId'])
    expect(JSON.stringify(selection)).not.toContain('key')
    expect(harness.resolveRuntimeTarget).not.toHaveBeenCalled()
    expect(harness.resolveRuntimeReasoningEffortProfile).not.toHaveBeenCalled()
    expectRuntimeNotStarted(harness.runtime)
  })

  it('projects reasoning capability without resolving a secret-bearing runtime target', async () => {
    const harness = makeHarness()

    await expect(harness.resolver.resolveActiveReasoningEffort('max')).resolves.toBe('max')

    expect(harness.resolveRuntimeReasoningEffortProfile).toHaveBeenCalledWith(
      harness.getSettings().providers[0],
      'model-a'
    )
    expect(harness.resolveRuntimeTarget).not.toHaveBeenCalled()
    expectRuntimeNotStarted(harness.runtime)
  })
})

describe('AgentBackendResolver configured and explicit targets', () => {
  it.each(['gemini', 'messages'] as const)(
    'reports no compatible Team model before starting Codex when Team only advertises %s',
    async (protocol) => {
      const provider = buildTeamProviderRecord('https://lab.example.com', {
        user: { id: 'member' },
        device: { id: 'desktop' },
        models: [{ id: 'model-a', protocols: [protocol] }]
      })
      const projection = new ProviderRuntimeProjectionOwner()
      const harness = makeHarness({
        settings: makeSettings({
          providers: [provider],
          activeProviderId: provider.id,
          activeModel: undefined,
          agentFrameworkId: 'codex'
        })
      })
      harness.resolveRuntimeTarget.mockImplementation((record, selection, framework) =>
        projection.resolveRuntimeTarget(record, selection, framework)
      )

      await expect(harness.resolver.resolveActiveBackend()).rejects.toThrow(
        'team has no models compatible with the current agent.'
      )
      await expect(harness.resolver.resolveActiveModelChangeTarget()).resolves.toBeUndefined()
      expectRuntimeNotStarted(harness.runtime)
    }
  )

  it('fails closed instead of rerouting an admitted backend after endpoint compatibility changes', async () => {
    let apiEndpoints: ProviderRuntimeTarget['apiEndpoints'] = ['chat-completions']
    const harness = makeHarness({
      settings: makeSettings({ agentFrameworkId: 'opencode' }),
      targetOverride: () => ({
        apiEndpoints,
        provider: { apiEndpoints }
      })
    })
    const admitted = {
      frameworkId: 'opencode' as const,
      providerId: 'provider-a',
      model: { kind: 'required' as const, id: 'model-a' },
      reasoningEffort: 'default' as const,
      expectedBackendId: 'opencode:provider-a',
      expectedModelRoute: 'opencode-openai' as const
    }

    await expect(harness.resolver.resolveAdmittedTarget(admitted)).resolves.toMatchObject({
      backendId: 'opencode:provider-a',
      modelRoute: 'opencode-openai'
    })

    apiEndpoints = ['messages']
    await expect(harness.resolver.resolveAdmittedTarget(admitted)).rejects.toThrow(
      'changed since admission'
    )
  })

  it('captures the click-time provider, model, framework, and effort as one explicit target', async () => {
    const harness = makeHarness({
      settings: makeSettings({ agentFrameworkId: 'codex', reasoningEffort: 'max' })
    })

    await expect(harness.resolver.captureExplicitTarget()).resolves.toEqual({
      frameworkId: 'codex',
      providerId: 'provider-a',
      model: { kind: 'required', id: 'model-a' },
      reasoningEffort: 'max'
    })
    expect(harness.resolveRuntimeTarget).not.toHaveBeenCalled()
    expectRuntimeNotStarted(harness.runtime)
  })

  it('forces direct API-key Codex Responses through the existing compatibility proxy', async () => {
    const harness = makeHarness({
      settings: makeSettings({ agentFrameworkId: 'codex' }),
      targetOverride: () => ({
        apiEndpoints: ['responses'],
        needsChatResponsesToChatCompletionsBridge: false,
        needsNativeResponsesCompatibility: false,
        provider: { apiEndpoints: ['responses'] }
      })
    })

    const backend = await harness.resolver.resolveExplicitTarget(
      {
        frameworkId: 'codex',
        providerId: 'provider-a',
        model: { kind: 'required', id: 'model-a' },
        reasoningEffort: 'high'
      },
      { forceCodexNativeResponsesCompatibility: true }
    )

    expect(backend.modelRoute).toBe('codex-responses-compatibility')
    expect(harness.createNativeResponsesProxy).toHaveBeenCalledOnce()
    expect(harness.createResponsesToChatCompletionsBridge).not.toHaveBeenCalled()
    expect(backend.responsesTransportLease).toBeDefined()
    await backend.responsesTransportLease?.release()
  })

  it('coalesces concurrent Codex home writes and checks the home again on a later launch', async () => {
    const provider: StoredProvider = {
      id: 'builtin-codex-subscription',
      type: 'codex-isolated',
      codexAuthMode: 'isolated',
      name: 'Codex subscription',
      model: 'gpt-5.4'
    }
    const harness = makeHarness({
      settings: makeSettings({
        providers: [provider],
        activeProviderId: provider.id,
        activeModel: provider.model,
        agentFrameworkId: 'codex'
      }),
      targetOverride: () => ({
        apiEndpoints: ['responses'],
        provider: { apiEndpoints: ['responses'] }
      })
    })
    const gate = Promise.withResolvers<undefined>()
    harness.ensureCodexSubscriptionHome.mockReturnValueOnce(gate.promise)
    const launch = (): Promise<ResolvedAgentBackend> => harness.resolver.resolveActiveBackend()
    const pair = Promise.all([launch(), launch()])
    await vi.waitFor(() => expect(harness.ensureCodexSubscriptionHome).toHaveBeenCalled())
    gate.resolve(undefined)
    await pair
    expect(harness.ensureCodexSubscriptionHome).toHaveBeenCalledOnce()
    await launch()
    expect(harness.ensureCodexSubscriptionHome).toHaveBeenCalledTimes(2)
  })

  it.each(['start', 'resume'] as const)(
    '%s Side chat with the same Codex subscription that resolves for Main',
    async (mode) => {
      const root = await mkdtemp(join(tmpdir(), 'side-chat-subscription-'))
      const provider: StoredProvider = {
        id: 'builtin-codex-subscription',
        type: 'codex-isolated',
        codexAuthMode: 'isolated',
        name: 'Codex subscription',
        model: 'gpt-5.4'
      }
      const harness = makeHarness({
        storageRoot: root,
        settings: makeSettings({
          providers: [provider],
          activeProviderId: provider.id,
          activeModel: provider.model,
          agentFrameworkId: 'codex'
        }),
        targetOverride: () => ({
          apiEndpoints: ['responses'],
          provider: { apiEndpoints: ['responses'] }
        })
      })
      let prepared: ResolvedAgentBackend | undefined
      const owner = new SideChatRuntimeOwner({
        appVersion: '0.26.0',
        configRoot: root,
        captureTarget: () => harness.resolver.captureExplicitTarget(),
        resolveTarget: (target, context) => harness.resolver.resolveExplicitTarget(target, context),
        relay: new SideChatRelayOwner({
          targetState: () => 'idle',
          appendRelay: async () => undefined
        }),
        persistence: {
          save: async (input) => input.sideChat,
          clear: async () => true
        },
        onEvent: vi.fn(),
        createRuntime: (options) => ({
          createSession: async () => {
            prepared = await options.resolveBackend!({
              forcedSkillIds: [],
              systemPromptAppends: []
            })
            return { sessionId: 'side-provider-session', frameworkId: 'codex' as const }
          },
          sendPrompt: async (request) => {
            options.callbacks?.onProviderPromptAccepted?.(request.sessionId)
            return { stopReason: 'end_turn' as const }
          },
          cancelPrompt: async () => {
            throw new Error('Unexpected cancellation during startup')
          },
          deleteSession: async () => {
            throw new Error('Unexpected deletion during startup')
          },
          resumeSession: async () => {
            prepared = await options.resolveBackend!({
              forcedSkillIds: [],
              systemPromptAppends: []
            })
            return { sessionId: 'side-provider-session', frameworkId: 'codex' as const }
          },
          respondToPermission: async () => {
            throw new Error('Unexpected permission during startup')
          },
          applyModelChange: async () => false,
          applyReasoningEffortChange: async () => false,
          requestProviderReconnect: async () => {
            prepared = await options.resolveBackend!({
              forcedSkillIds: [],
              systemPromptAppends: []
            })
          },
          shutdownForQuit: async () => ({ reaped: true })
        })
      })
      try {
        const home = join(root, 'codex-subscription')
        await mkdir(home, { recursive: true })
        await writeFile(
          join(home, 'auth.json'),
          JSON.stringify({
            tokens: { access_token: 'test-only-token' }
          })
        )
        const target = await harness.resolver.captureExplicitTarget()
        await expect(harness.resolver.resolveExplicitTarget(target)).resolves.toMatchObject({
          providerId: provider.id
        })
        if (mode === 'start') {
          await expect(
            owner.start({
              parentSessionId: 'main-session',
              projectId: 'project',
              text: 'Explain this separately.'
            })
          ).resolves.toMatchObject({ frameworkId: 'codex' })
        } else {
          owner.hydrate([
            {
              parentSessionId: 'main-session',
              projectId: 'project',
              sideChat: {
                version: 1,
                id: 'side-chat-restored',
                lifecycle: 'open',
                frameworkId: 'codex',
                providerId: provider.id,
                backendId: `codex:${provider.id}`,
                providerSessionId: 'side-provider-session',
                historyPreamble: 'Main conversation snapshot.',
                entries: [],
                createdAt: 1,
                updatedAt: 2
              }
            }
          ])
          await expect(
            owner.send({ sideSessionId: 'side-chat-restored', text: 'Continue.' })
          ).resolves.toBeUndefined()
        }
        const sideHome = prepared!.env.CODEX_HOME!
        expect(sideHome).not.toBe(home)
        await expect(readFile(join(sideHome, 'auth.json'), 'utf8')).resolves.toContain(
          'test-only-token'
        )
        expect(JSON.parse(prepared!.env.CODEX_CONFIG!)).toMatchObject({
          features: {
            shell_tool: false,
            multi_agent: false,
            code_mode: false,
            apply_patch_freeform: false
          },
          tools: { web_search: false }
        })
        await writeFile(
          join(home, 'auth.json'),
          JSON.stringify({ tokens: { access_token: 'refreshed-test-token' } })
        )
        await owner.requestProviderReconnect()
        expect(prepared!.env.CODEX_HOME).toBe(sideHome)
        await expect(readFile(join(sideHome, 'auth.json'), 'utf8')).resolves.toContain(
          'refreshed-test-token'
        )
        expect(prepared?.providerId).toBe(provider.id)
        expect(harness.createNativeResponsesProxy).not.toHaveBeenCalled()
        expect(harness.createResponsesToChatCompletionsBridge).not.toHaveBeenCalled()
      } finally {
        await owner.shutdown()
        await rm(root, { recursive: true, force: true })
      }
    }
  )

  it('fails closed for Codex subscription reconstruction before starting a runtime', async () => {
    const provider: StoredProvider = {
      id: 'builtin-codex-subscription',
      type: 'codex-isolated',
      codexAuthMode: 'isolated',
      name: 'Codex subscription',
      model: 'gpt-5.4'
    }
    const harness = makeHarness({
      settings: makeSettings({
        providers: [provider],
        activeProviderId: provider.id,
        activeModel: provider.model,
        agentFrameworkId: 'codex'
      }),
      targetOverride: () => ({
        apiEndpoints: ['responses'],
        provider: { apiEndpoints: ['responses'] }
      })
    })

    await expect(
      harness.resolver.resolveExplicitTarget(
        {
          frameworkId: 'codex',
          providerId: provider.id,
          model: { kind: 'required', id: 'gpt-5.4' },
          reasoningEffort: 'high'
        },
        { forceCodexNativeResponsesCompatibility: true }
      )
    ).rejects.toThrow('unavailable with Codex subscription authentication')
    expect(harness.createNativeResponsesProxy).not.toHaveBeenCalled()
    expectRuntimeNotStarted(harness.runtime)
  })

  it('keeps projecting learned HTTPS while the Codex subscription preference remains Auto', async () => {
    const provider: StoredProvider = {
      id: 'builtin-codex-subscription',
      type: 'codex-isolated',
      codexAuthMode: 'isolated',
      codexTransport: 'auto',
      codexAutoUseHttps: true,
      name: 'Codex subscription',
      model: 'gpt-5.4'
    }
    const harness = makeHarness({
      settings: makeSettings({
        providers: [provider],
        activeProviderId: provider.id,
        activeModel: provider.model,
        agentFrameworkId: 'codex'
      }),
      targetOverride: () => ({
        apiEndpoints: ['responses'],
        provider: {
          type: 'codex-isolated',
          codexAuthMode: 'isolated',
          codexTransport: 'auto',
          codexAutoUseHttps: true,
          apiEndpoints: ['responses']
        }
      })
    })

    const backend = await harness.resolver.resolveExplicitTarget({
      frameworkId: 'codex',
      providerId: provider.id,
      model: { kind: 'required', id: 'gpt-5.4' },
      reasoningEffort: 'high'
    })

    expect(harness.ensureCodexSubscriptionHome).toHaveBeenCalledWith('https')
    expect(backend.codexSubscriptionTransport).toBe('https')
    expect(backend.sessionOptions).toMatchObject({
      [OPEN_SCIENCE_SKILL_RUNTIME_SESSION_OPTION]: {
        root: join('/storage', 'codex-subscription'),
        skillsDirectory: join('/storage', 'codex-subscription', 'skills')
      }
    })
  })

  it.each(['https', 'websocket'] as const)(
    'ignores automatic transport memory for the manual %s preference',
    async (codexTransport) => {
      const provider: StoredProvider = {
        id: 'builtin-codex-subscription',
        type: 'codex-isolated',
        codexAuthMode: 'isolated',
        codexTransport,
        codexAutoUseHttps: true,
        name: 'Codex subscription',
        model: 'gpt-5.4'
      }
      const harness = makeHarness({
        settings: makeSettings({
          providers: [provider],
          activeProviderId: provider.id,
          activeModel: provider.model,
          agentFrameworkId: 'codex'
        }),
        targetOverride: () => ({
          apiEndpoints: ['responses'],
          provider: {
            type: 'codex-isolated',
            codexAuthMode: 'isolated',
            codexTransport,
            codexAutoUseHttps: true,
            apiEndpoints: ['responses']
          }
        })
      })

      const backend = await harness.resolver.resolveExplicitTarget({
        frameworkId: 'codex',
        providerId: provider.id,
        model: { kind: 'required', id: 'gpt-5.4' },
        reasoningEffort: 'high'
      })

      expect(harness.ensureCodexSubscriptionHome).toHaveBeenCalledWith(codexTransport)
      expect(backend.codexSubscriptionTransport).toBe(codexTransport)
    }
  )

  it('registers third-party Claude model ids through canonical override lanes', async () => {
    const provider: StoredProvider = {
      ...makeStoredProvider('provider-a', 'third-party/model-a'),
      type: 'official',
      vendorId: 'deepseek',
      fetchedModels: ['third-party/model-a', 'third-party/model-b']
    }
    const harness = makeHarness({
      settings: makeSettings({
        providers: [provider],
        activeProviderId: provider.id,
        activeModel: provider.model,
        agentFrameworkId: 'claude-code'
      }),
      targetOverride: () => ({
        apiEndpoints: ['messages'],
        provider: { type: 'custom', apiEndpoints: ['messages'], vendorId: 'deepseek' }
      })
    })
    harness.resolveRuntimeModelCatalog.mockImplementation((storedProvider, framework) =>
      ['third-party/model-a', 'third-party/model-b'].map((model) =>
        harness.resolveRuntimeTarget(storedProvider, { kind: 'required', model }, framework)
      )
    )

    const backend = await harness.resolver.resolveActiveBackend()
    const modelConfig = (backend.sessionOptions as { settings?: unknown })?.settings

    expect(modelConfig).toMatchObject({
      availableModels: ['third-party/model-a', 'third-party/model-b'],
      modelOverrides: {
        'third-party/model-a': 'third-party/model-a',
        'third-party/model-b': 'third-party/model-b'
      }
    })
    expect(harness.runtime.provisionClaudeRuntimeConfig).toHaveBeenCalledWith(
      harness.getSettings(),
      new Set(),
      {
        availableModels: ['third-party/model-a', 'third-party/model-b'],
        modelOverrides: {
          'third-party/model-a': 'third-party/model-a',
          'third-party/model-b': 'third-party/model-b'
        }
      },
      true,
      undefined
    )
    expect(JSON.stringify(modelConfig)).not.toContain('plain:key-a')
  })

  it('keeps Claude Code on a recognized alias while the xAI loopback pins grok-4.6', async () => {
    const provider: StoredProvider = {
      id: 'builtin-xai-subscription',
      type: 'xai-subscription',
      name: 'xAI (Grok) OAuth',
      apiEndpoints: ['messages', 'chat-completions', 'responses'],
      model: 'grok-4.6'
    }
    const harness = makeHarness({
      settings: makeSettings({
        providers: [provider],
        activeProviderId: provider.id,
        activeModel: provider.model,
        agentFrameworkId: 'claude-code'
      }),
      getXaiOAuthAccessToken: vi.fn(async () => 'xai-access'),
      targetOverride: () => ({
        apiEndpoints: ['messages', 'chat-completions', 'responses'],
        provider: {
          type: 'xai-subscription',
          vendorId: 'xai',
          apiEndpoints: ['messages', 'chat-completions', 'responses'],
          model: 'grok-4.6',
          key: undefined
        }
      })
    })
    harness.resolveRuntimeModelCatalog.mockImplementation((storedProvider, framework) =>
      ['grok-4.6', 'grok-4.5'].map((model) =>
        harness.resolveRuntimeTarget(storedProvider, { kind: 'required', model }, framework)
      )
    )

    const backend = await harness.resolver.resolveActiveBackend()
    try {
      expect((backend.sessionOptions as { settings?: unknown })?.settings).toEqual({
        skipWebFetchPreflight: true,
        disableBundledSkills: true,
        permissions: { ask: ['WebFetch'], deny: ['Read(//storage/claude-private/**)'] }
      })
      expect(harness.runtime.provisionClaudeRuntimeConfig).toHaveBeenCalledWith(
        harness.getSettings(),
        new Set(),
        null,
        true,
        undefined
      )
      expect(backend.env).toMatchObject({
        ANTHROPIC_MODEL: 'sonnet',
        ANTHROPIC_DEFAULT_SONNET_MODEL: 'sonnet',
        ANTHROPIC_DEFAULT_OPUS_MODEL: 'opus',
        ANTHROPIC_DEFAULT_HAIKU_MODEL: 'haiku',
        ANTHROPIC_DEFAULT_FABLE_MODEL: 'fable',
        ANTHROPIC_BASE_URL: expect.stringMatching(/^http:\/\/127\.0\.0\.1:\d+$/)
      })
      expect(backend.providerConfiguration).toEqual({
        providerId: 'main',
        apiType: 'anthropic',
        baseUrl: backend.env.ANTHROPIC_BASE_URL,
        headers: { 'x-api-key': backend.env.ANTHROPIC_AUTH_TOKEN }
      })
      expect(backend.env).not.toHaveProperty('ANTHROPIC_CUSTOM_MODEL_OPTION')
    } finally {
      await backend.messagesBridgeLease?.release()
    }
  })

  it.each(['resolveActiveSpawnConfig', 'resolveActiveBackend'] as const)(
    '%s isolates shared Claude settings while preserving the login directory',
    async (method) => {
      const provider: StoredProvider = {
        id: 'claude-shared',
        type: 'claude-shared',
        name: 'Claude'
      }
      const harness = makeHarness({
        settings: makeSettings({ providers: [provider], activeProviderId: provider.id })
      })

      const config = await harness.resolver[method]()

      expect(config.sessionOptions).toMatchObject({
        settingSources: [],
        strictMcpConfig: true,
        permissionMode: 'default',
        settings: {
          disableBundledSkills: true,
          permissions: { deny: ['Read(//storage/claude-private/**)'] }
        }
      })
      const env = 'envOverrides' in config ? config.envOverrides : config.env
      expect(env).toHaveProperty('CLAUDE_CONFIG_DIR', '/user/.claude')
    }
  )

  it.each(['claude-shared', 'claude-isolated', 'custom'] as const)(
    'isolates native grants and mounts the Skill projection read-only for %s Claude sessions',
    async (providerType) => {
      const provider: StoredProvider = {
        ...makeStoredProvider('claude-provider'),
        type: providerType
      }
      const harness = makeHarness({
        settings: makeSettings({
          providers: [provider],
          activeProviderId: provider.id,
          activeModel: provider.model
        })
      })

      const profile = await harness.runtime.provisionClaudeRuntimeConfig()
      const permissions = {
        ...profile.privateSettings.permissions,
        allow: ['Read', 'Write', 'Edit'],
        ask: ['WebSearch', 'WebFetch']
      }
      harness.runtime.provisionClaudeRuntimeConfig.mockResolvedValue({
        ...profile,
        privateSettings: { ...profile.privateSettings, permissions }
      })
      const backend = await harness.resolver.resolveActiveBackend()
      const projectionRoot = '/storage/runtime-support/agent-skills/claude/v1/revision-1'

      expect(backend.sessionOptions).not.toHaveProperty('plugins')
      expect(backend.sessionOptions).toMatchObject({
        additionalDirectories: [projectionRoot],
        sandbox: {
          filesystem: {
            allowRead: [projectionRoot],
            denyWrite: [projectionRoot]
          }
        }
      })
      expect(backend.sessionOptions).toHaveProperty('settingSources', [])
      expect(backend.sessionOptions).toHaveProperty('settings.permissions', {
        deny: ['Read(//storage/claude-private/**)'],
        ask: ['WebSearch', 'WebFetch']
      })
      expect(permissions.allow).toEqual(['Read', 'Write', 'Edit'])
      expect(backend.sessionOptions).not.toHaveProperty('strictPluginOnlyCustomization')
    }
  )

  it('leaves application prompt appends to the Claude session presentation owner', async () => {
    const harness = makeHarness()

    const backend = await harness.resolver.resolveExplicitTarget(
      {
        frameworkId: 'claude-code',
        providerId: 'provider-a',
        model: { kind: 'required', id: 'model-a' },
        reasoningEffort: 'high'
      },
      { systemPromptAppends: ['Stable Open-Science app guidance.'] }
    )

    expect(backend.systemPromptAppends?.join('\n')).toContain(
      join('/storage', 'skills', 'personal')
    )
    expect(backend.systemPromptAppends?.join('\n')).not.toContain(
      'Stable Open-Science app guidance.'
    )
    await backend.messagesBridgeLease?.release()
  })

  it('persists application guidance before user Skill directories for OpenCode', async () => {
    const harness = makeHarness()
    const applicationGuidance = 'Stable Open-Science app guidance.'

    const backend = await harness.resolver.resolveExplicitTarget(
      {
        frameworkId: 'opencode',
        providerId: 'provider-a',
        model: { kind: 'required', id: 'model-a' },
        reasoningEffort: 'high'
      },
      { systemPromptAppends: [applicationGuidance] }
    )
    const instructions = backend.persistentSystemPrompt ?? ''

    expect(instructions.indexOf(applicationGuidance)).toBeGreaterThanOrEqual(0)
    expect(instructions.indexOf('<open_science_user_skill_directories>')).toBeGreaterThan(
      instructions.indexOf(applicationGuidance)
    )
    await backend.providerTransportLease?.release()
  })

  it.each([
    { name: 'Claude Code', frameworkId: 'claude-code' as const, target: {} },
    { name: 'OpenCode', frameworkId: 'opencode' as const, target: {} },
    {
      name: 'Codex Responses',
      frameworkId: 'codex' as const,
      target: { provider: { apiEndpoints: ['responses'] as const } }
    }
  ])('omits Skill and Connector context for a restricted $name backend', async (testCase) => {
    const harness = makeHarness({
      connectorIds: ['pubmed'],
      targetOverride: () => testCase.target
    })
    const restrictedPrompt = 'Restricted single-purpose prompt.'

    const backend = await harness.resolver.resolveExplicitTarget(
      {
        frameworkId: testCase.frameworkId,
        providerId: 'provider-a',
        model: { kind: 'provider-default' },
        reasoningEffort: 'high'
      },
      {
        systemPromptAppends: [restrictedPrompt],
        includeSkillAndConnectorContext: false
      }
    )
    const instructions =
      testCase.frameworkId === 'claude-code'
        ? backend.systemPromptAppends?.join('\n\n')
        : backend.persistentSystemPrompt

    if (testCase.frameworkId === 'claude-code') {
      expect(instructions).toBe('')
    } else {
      expect(instructions).toBe(restrictedPrompt)
    }
    expect(instructions).not.toContain('<open_science_user_skill_directories>')
    expect(instructions).not.toContain('# Open-Science data connector conventions')
    expect(harness.runtime.prepareAgentSkillDiscovery).not.toHaveBeenCalled()
    if (testCase.frameworkId === 'claude-code') {
      expect(harness.runtime.provisionClaudeRuntimeConfig).toHaveBeenCalledWith(
        harness.getSettings(),
        new Set(),
        expect.anything(),
        false,
        undefined
      )
    }
    await backend.messagesBridgeLease?.release()
    await backend.responsesTransportLease?.release()
    await backend.providerTransportLease?.release()
  })

  it('sets the Claude output budget only for a restricted target with a known limit', async () => {
    const harness = makeHarness({
      targetOverride: () => ({ provider: { maxOutputTokens: 64_000 } })
    })
    const target = await harness.resolver.captureExplicitTarget()
    const restricted = await harness.resolver.resolveExplicitTarget(target, {
      includeSkillAndConnectorContext: false,
      useResolvedModelOutputLimit: true
    })
    const capped = await harness.resolver.resolveExplicitTarget(target, {
      includeSkillAndConnectorContext: false,
      useResolvedModelOutputLimit: true,
      maxOutputTokens: 8192
    })
    const higher = await harness.resolver.resolveExplicitTarget(target, {
      useResolvedModelOutputLimit: true,
      maxOutputTokens: 128000
    })
    const main = await harness.resolver.resolveActiveBackend()
    try {
      expect(capped.env.CLAUDE_CODE_MAX_OUTPUT_TOKENS).toBe('8192')
      expect(higher.env.CLAUDE_CODE_MAX_OUTPUT_TOKENS).toBe('64000')
      expect(restricted.env.CLAUDE_CODE_MAX_OUTPUT_TOKENS).toBe('64000')
      expect(main.env).not.toHaveProperty('CLAUDE_CODE_MAX_OUTPUT_TOKENS')
    } finally {
      await restricted.messagesBridgeLease?.release()
      await capped.messagesBridgeLease?.release()
      await higher.messagesBridgeLease?.release()
      await main.messagesBridgeLease?.release()
    }
  })

  it('applies an explicit task ceiling to a custom Claude target without a published limit', async () => {
    const harness = makeHarness()
    const target = {
      ...(await harness.resolver.captureExplicitTarget()),
      reasoningEffort: 'low' as const
    }
    const restricted = await harness.resolver.resolveExplicitTarget(target, {
      useResolvedModelOutputLimit: true,
      maxOutputTokens: 8192
    })
    try {
      expect(restricted.env).toMatchObject({
        CLAUDE_CODE_MAX_OUTPUT_TOKENS: '8192',
        CLAUDE_CODE_EFFORT_LEVEL: 'low'
      })
    } finally {
      await restricted.messagesBridgeLease?.release()
    }
  })

  it('keeps a single Claude target behind loopback and projects its model target', async () => {
    const harness = makeHarness()
    const backend = await harness.resolver.resolveActiveBackend()

    expect(backend.messagesBridgeLease).toBeDefined()
    expect(harness.createMessagesBridge).toHaveBeenCalledWith(
      [
        {
          id: JSON.stringify(['provider-a', 'model-a']),
          baseUrl: 'https://gateway.example',
          key: 'plain:provider-a-key-ref',
          model: 'model-a'
        }
      ],
      JSON.stringify(['provider-a', 'model-a'])
    )
    await expect(harness.resolver.resolveActiveModelChangeTarget()).resolves.toMatchObject({
      messagesBridgeTargetId: JSON.stringify(['provider-a', 'model-a'])
    })
    await backend.messagesBridgeLease?.release()
  })

  it('routes configured Claude API providers through one retargetable loopback generation', async () => {
    const deepseek = {
      ...makeStoredProvider('deepseek', 'deepseek-v4-pro'),
      baseUrl: 'https://api.deepseek.example'
    }
    const kimi = {
      ...makeStoredProvider('kimi', 'kimi-k3'),
      baseUrl: 'https://api.kimi.example'
    }
    const harness = makeHarness({
      settings: makeSettings({
        providers: [deepseek, kimi],
        activeProviderId: deepseek.id,
        activeModel: deepseek.model,
        agentFrameworkId: 'claude-code'
      }),
      targetOverride: (_provider, _selection, frameworkId) => ({
        apiEndpoints: frameworkId === 'claude-code' ? ['messages'] : ['chat-completions'],
        provider: { apiEndpoints: ['messages'] }
      })
    })

    const backend = await harness.resolver.resolveActiveBackend()

    expect(harness.createMessagesBridge).toHaveBeenCalledWith(
      [
        {
          id: JSON.stringify(['deepseek', 'deepseek-v4-pro']),
          baseUrl: 'https://api.deepseek.example',
          key: 'plain:deepseek-key-ref',
          model: 'deepseek-v4-pro'
        },
        {
          id: JSON.stringify(['kimi', 'kimi-k3']),
          baseUrl: 'https://api.kimi.example',
          key: 'plain:kimi-key-ref',
          model: 'kimi-k3'
        }
      ],
      JSON.stringify(['deepseek', 'deepseek-v4-pro'])
    )
    expect(backend.env).toMatchObject({
      ANTHROPIC_BASE_URL: 'http://127.0.0.1:41003',
      ANTHROPIC_AUTH_TOKEN: 'anthropic-bridge-token'
    })
    expect(JSON.stringify(backend)).not.toContain('plain:deepseek-key-ref')
    expect(JSON.stringify(backend)).not.toContain('plain:kimi-key-ref')

    harness.setSettings({
      ...harness.getSettings(),
      activeProviderId: kimi.id,
      activeModel: kimi.model
    })
    await expect(harness.resolver.resolveActiveModelChangeTarget()).resolves.toMatchObject({
      backendId: 'claude-code:kimi',
      model: 'kimi-k3',
      messagesBridgeTargetId: JSON.stringify(['kimi', 'kimi-k3'])
    })

    backend.messagesBridgeLease?.setTarget(JSON.stringify(['kimi', 'kimi-k3']))
    expect(harness.messagesBridges[0].setTarget).toHaveBeenCalledWith(
      JSON.stringify(['kimi', 'kimi-k3'])
    )
    await backend.messagesBridgeLease?.release()
    expect(harness.messagesBridges[0].close).toHaveBeenCalledOnce()
  })

  it('resolves a secret-free live model target without starting runtime resources', async () => {
    const harness = makeHarness({
      settings: makeSettings({ agentFrameworkId: 'codex', reasoningEffort: 'max' }),
      targetOverride: () => ({
        apiEndpoints: ['chat-completions'],
        needsChatResponsesToChatCompletionsBridge: true,
        provider: {
          apiEndpoints: ['chat-completions'],
          vendorId: 'deepseek',
          supportsImageInput: true,
          reasoningEffortTransport: 'deepseek'
        }
      })
    })

    const target = await harness.resolver.resolveActiveModelChangeTarget()

    expect(target).toEqual({
      frameworkId: 'codex',
      providerId: 'provider-a',
      backendId: 'codex:provider-a',
      route: 'codex-bridge',
      model: 'model-a',
      sessionModel: CODEX_BRIDGE_MODEL,
      sessionModelRequired: false,
      supportsImageInput: true,
      reasoningEffort: 'max',
      contextWindow: 128_000,
      bridge: {
        model: 'model-a',
        vendorId: 'deepseek',
        reasoningEffortTransport: 'deepseek'
      }
    })
    expect(JSON.stringify(target)).not.toContain('plain:key-a')
    expect(harness.createResponsesToChatCompletionsBridge).not.toHaveBeenCalled()
    expectRuntimeNotStarted(harness.runtime)
  })

  it('distinguishes OpenCode endpoint routes so cross-route model changes reconnect', async () => {
    const harness = makeHarness({
      settings: makeSettings({ agentFrameworkId: 'opencode' }),
      targetOverride: () => ({
        apiEndpoints: ['chat-completions'],
        provider: { apiEndpoints: ['chat-completions'] }
      })
    })

    await expect(harness.resolver.resolveActiveModelChangeTarget()).resolves.toMatchObject({
      route: 'opencode-openai'
    })
  })

  it('uses loadable skill names as directory IDs for OpenCode 2.x', async () => {
    const harness = makeHarness({ settings: makeSettings({ agentFrameworkId: 'opencode' }) })
    harness.runtime.probeOpencodeVersion.mockResolvedValue('2.2.7')

    const backend = await harness.resolver.resolveActiveBackend()

    expect(harness.runtime.prepareAgentSkillDiscovery).toHaveBeenCalledWith(
      expect.anything(),
      join('/storage', 'opencode', 'config', 'opencode'),
      expect.any(Set),
      undefined,
      { directoryLayout: 'agent-facing-shared' }
    )
    await backend.providerTransportLease?.release()
  })

  it('does not pass removed listener flags to OpenCode 2.x ACP', async () => {
    const harness = makeHarness({ settings: makeSettings({ agentFrameworkId: 'opencode' }) })
    harness.runtime.probeOpencodeVersion.mockResolvedValue('2.1.4')

    const backend = await harness.resolver.resolveActiveBackend()

    // Official @opencode/cli 2.1.4 exits before initialize with either of these flags (#3893).
    expect(backend.args ?? []).not.toContain('--port')
    expect(backend.args ?? []).not.toContain('--hostname')
    expect(harness.runtime.probeOpencodeVersion).toHaveBeenCalledWith('/runtime/opencode')
    expect(harness.runtime.supportsOpenCodeDesktop).not.toHaveBeenCalled()
    expect(harness.runtime.reserveOpenCodeUsagePort).not.toHaveBeenCalled()
    await backend.providerTransportLease?.release()
  })

  it.each([undefined, '3.0.0', 'not-a-version'])(
    'refuses an unverified OpenCode protocol version %s',
    async (version) => {
      const harness = makeHarness({ settings: makeSettings({ agentFrameworkId: 'opencode' }) })
      harness.runtime.probeOpencodeVersion.mockResolvedValue(version as string)
      await expect(harness.resolver.resolveActiveBackend()).rejects.toThrow(
        'supported OpenCode CLI version'
      )
      expect(harness.runtime.reserveOpenCodeUsagePort).not.toHaveBeenCalled()
    }
  )

  it('distinguishes an OpenCode version probe failure from an unsupported version', async () => {
    const harness = makeHarness({ settings: makeSettings({ agentFrameworkId: 'opencode' }) })
    const cause = Object.assign(new Error('process could not start'), { code: 'ENOMEM' })
    harness.runtime.probeOpencodeVersion.mockRejectedValue(cause)
    await expect(harness.resolver.resolveActiveBackend()).rejects.toMatchObject({
      message: 'OpenCode CLI version check failed.',
      cause
    })
    expect(harness.runtime.reserveOpenCodeUsagePort).not.toHaveBeenCalled()
  })

  it('pre-registers immutable OpenCode provider routes without exposing upstream credentials', async () => {
    const providerA = {
      ...makeStoredProvider('provider-a', 'model-a'),
      baseUrl: 'https://provider-a.example/v1'
    }
    const providerB = {
      ...makeStoredProvider('provider-b', 'model-b'),
      baseUrl: 'https://provider-b.example/custom'
    }
    const harness = makeHarness({
      settings: makeSettings({
        providers: [providerA, providerB],
        activeProviderId: providerA.id,
        activeModel: providerA.model,
        agentFrameworkId: 'opencode'
      }),
      targetOverride: () => ({
        apiEndpoints: ['chat-completions'],
        provider: { apiEndpoints: ['chat-completions'] }
      })
    })

    const backend = await harness.resolver.resolveActiveBackend()
    const providerAId = opencodeTransportProviderId(providerA.id, 'model-a')
    const providerBId = opencodeTransportProviderId(providerB.id, 'model-b')
    const configFiles = harness.runtime.materializeAgentConfigFiles.mock.calls[0]?.[0] ?? []
    const opencodeConfig = configFiles.find((file) => file.path.endsWith('opencode.json'))

    expect(harness.createProtocolForwardingBridge).toHaveBeenNthCalledWith(
      1,
      [
        {
          id: JSON.stringify(['opencode', 'provider-a', 'model-a']),
          wire: 'chat-completions',
          endpoint: 'https://provider-a.example/v1/chat/completions',
          adaptStream: expect.any(Function),
          key: 'plain:provider-a-key-ref',
          model: 'model-a'
        }
      ],
      JSON.stringify(['opencode', 'provider-a', 'model-a'])
    )
    expect(harness.createProtocolForwardingBridge).toHaveBeenNthCalledWith(
      2,
      [
        {
          id: JSON.stringify(['opencode', 'provider-b', 'model-b']),
          wire: 'chat-completions',
          endpoint: 'https://provider-b.example/custom/chat/completions',
          adaptStream: expect.any(Function),
          key: 'plain:provider-b-key-ref',
          model: 'model-b'
        }
      ],
      JSON.stringify(['opencode', 'provider-b', 'model-b'])
    )
    expect(backend.sessionModel).toBe(`${providerAId}/model-a`)
    expect(opencodeConfig?.content).toContain(providerAId)
    expect(opencodeConfig?.content).toContain(providerBId)
    expect(JSON.stringify(backend)).not.toContain('plain:provider-a-key-ref')
    expect(JSON.stringify(backend)).not.toContain('plain:provider-b-key-ref')
    expect(
      backend.providerTransportLease?.setTarget(
        JSON.stringify(['opencode', 'provider-b', 'model-b'])
      )
    ).toBe(true)

    harness.setSettings({
      ...harness.getSettings(),
      activeProviderId: providerB.id,
      activeModel: providerB.model
    })
    await expect(harness.resolver.resolveActiveModelChangeTarget()).resolves.toMatchObject({
      backendId: 'opencode:provider-b',
      route: 'opencode-openai',
      sessionModel: `${providerBId}/model-b`,
      providerTransportTargetId: JSON.stringify(['opencode', 'provider-b', 'model-b'])
    })

    await backend.providerTransportLease?.release()
    expect(harness.protocolForwardingBridges[0].close).toHaveBeenCalledOnce()
    expect(harness.protocolForwardingBridges[1].close).toHaveBeenCalledOnce()
  })

  it('pre-registers immutable Anthropic routes for OpenCode providers', async () => {
    const providerA = {
      ...makeStoredProvider('provider-a', 'model-a'),
      baseUrl: 'https://provider-a.example/anthropic'
    }
    const providerB = {
      ...makeStoredProvider('provider-b', 'model-b'),
      baseUrl: 'https://provider-b.example/anthropic'
    }
    const harness = makeHarness({
      settings: makeSettings({
        providers: [providerA, providerB],
        activeProviderId: providerA.id,
        activeModel: providerA.model,
        agentFrameworkId: 'opencode'
      }),
      targetOverride: () => ({
        apiEndpoints: ['messages'],
        provider: { apiEndpoints: ['messages'] }
      })
    })

    const backend = await harness.resolver.resolveActiveBackend()
    const providerATargetId = JSON.stringify(['opencode', 'provider-a', 'model-a'])
    const providerBTargetId = JSON.stringify(['opencode', 'provider-b', 'model-b'])

    expect(harness.createMessagesBridge).toHaveBeenNthCalledWith(
      1,
      [
        {
          id: providerATargetId,
          baseUrl: 'https://provider-a.example/anthropic',
          key: 'plain:provider-a-key-ref',
          model: 'model-a'
        }
      ],
      providerATargetId
    )
    expect(harness.createMessagesBridge).toHaveBeenNthCalledWith(
      2,
      [
        {
          id: providerBTargetId,
          baseUrl: 'https://provider-b.example/anthropic',
          key: 'plain:provider-b-key-ref',
          model: 'model-b'
        }
      ],
      providerBTargetId
    )
    expect(backend.providerTransportLease?.setTarget(providerBTargetId)).toBe(true)
    expect(JSON.stringify(backend)).not.toContain('plain:provider-a-key-ref')
    expect(JSON.stringify(backend)).not.toContain('plain:provider-b-key-ref')
  })

  it('retargets a Codex Chat bridge across pre-registered providers', async () => {
    const providerA = {
      ...makeStoredProvider('provider-a', 'model-a'),
      baseUrl: 'https://provider-a.example/v1'
    }
    const providerB = {
      ...makeStoredProvider('provider-b', 'model-b'),
      baseUrl: 'https://provider-b.example/custom'
    }
    const harness = makeHarness({
      settings: makeSettings({
        providers: [providerA, providerB],
        activeProviderId: providerA.id,
        activeModel: providerA.model,
        agentFrameworkId: 'codex'
      }),
      targetOverride: () => ({
        apiEndpoints: ['chat-completions'],
        needsChatResponsesToChatCompletionsBridge: true,
        provider: { apiEndpoints: ['chat-completions'] }
      })
    })

    const backend = await harness.resolver.resolveActiveBackend()
    const providerBTargetId = JSON.stringify(['codex', 'provider-b', 'model-b'])

    expect(backend.providerTransportLease?.setTarget(providerBTargetId)).toBe(true)
    expect(harness.responsesToChatCompletionsBridges[0].setTarget).toHaveBeenCalledWith(
      expect.objectContaining({
        baseUrl: 'https://provider-b.example/custom',
        key: 'plain:provider-b-key-ref',
        model: 'model-b'
      })
    )

    harness.setSettings({
      ...harness.getSettings(),
      activeProviderId: providerB.id,
      activeModel: providerB.model
    })
    await expect(harness.resolver.resolveActiveModelChangeTarget()).resolves.toMatchObject({
      backendId: 'codex:provider-b',
      route: 'codex-bridge',
      providerTransportTargetId: providerBTargetId
    })
  })

  it('retargets Codex Responses compatibility across pre-registered providers', async () => {
    const providerA = {
      ...makeStoredProvider('provider-a', 'model-a'),
      baseUrl: 'https://provider-a.example/v1'
    }
    const providerB = {
      ...makeStoredProvider('provider-b', 'model-b'),
      baseUrl: 'https://provider-b.example/custom'
    }
    const harness = makeHarness({
      settings: makeSettings({
        providers: [providerA, providerB],
        activeProviderId: providerA.id,
        activeModel: providerA.model,
        agentFrameworkId: 'codex'
      }),
      targetOverride: () => ({
        apiEndpoints: ['responses'],
        needsNativeResponsesCompatibility: true,
        provider: { apiEndpoints: ['responses'] }
      })
    })

    const backend = await harness.resolver.resolveActiveBackend()
    const providerBTargetId = JSON.stringify(['codex', 'provider-b', 'model-b'])

    expect(backend.providerTransportLease?.setTarget(providerBTargetId)).toBe(true)
    expect(harness.nativeResponsesProxies[0].setTarget).toHaveBeenCalledWith(
      expect.objectContaining({
        baseUrl: 'https://provider-b.example/custom',
        key: 'plain:provider-b-key-ref',
        model: 'model-b'
      })
    )
  })

  it('routes native Codex Responses providers through one retargetable loopback', async () => {
    const providerA = {
      ...makeStoredProvider('provider-a', 'model-a'),
      baseUrl: 'https://provider-a.example/v1'
    }
    const providerB = {
      ...makeStoredProvider('provider-b', 'model-b'),
      baseUrl: 'https://provider-b.example/custom'
    }
    const harness = makeHarness({
      settings: makeSettings({
        providers: [providerA, providerB],
        activeProviderId: providerA.id,
        activeModel: providerA.model,
        agentFrameworkId: 'codex'
      }),
      targetOverride: () => ({
        apiEndpoints: ['responses'],
        provider: { apiEndpoints: ['responses'], vendorId: 'openai' }
      })
    })

    const backend = await harness.resolver.resolveActiveBackend()
    const providerATargetId = JSON.stringify(['codex', 'provider-a', 'model-a'])
    const providerBTargetId = JSON.stringify(['codex', 'provider-b', 'model-b'])

    expect(harness.createProtocolForwardingBridge).toHaveBeenCalledWith(
      [
        {
          id: providerATargetId,
          wire: 'responses',
          endpoint: 'https://provider-a.example/v1/responses',
          key: 'plain:provider-a-key-ref',
          model: 'model-a'
        },
        {
          id: providerBTargetId,
          wire: 'responses',
          endpoint: 'https://provider-b.example/custom/responses',
          key: 'plain:provider-b-key-ref',
          model: 'model-b'
        }
      ],
      providerATargetId
    )
    expect(backend.authentication).toEqual({
      methodId: 'api-key',
      _meta: { 'api-key': { apiKey: 'openai-bridge-token-0' } }
    })
    expect(backend.providerTransportLease?.setTarget(providerBTargetId)).toBe(true)
    expect(harness.protocolForwardingBridges[0].setTarget).toHaveBeenCalledWith(providerBTargetId)
    expect(JSON.stringify(backend)).not.toContain('plain:provider-a-key-ref')
    expect(JSON.stringify(backend)).not.toContain('plain:provider-b-key-ref')
  })

  it('produces equivalent stable backends for configured and provider-default explicit targets', async () => {
    const settings = makeSettings()
    const harness = makeHarness({ settings })

    const configured = await harness.resolver.resolveActiveBackend()
    const explicit = await harness.resolver.resolveExplicitTarget({
      frameworkId: 'claude-code',
      providerId: 'provider-a',
      model: { kind: 'provider-default' },
      reasoningEffort: 'high'
    })

    const { messagesBridgeLease: configuredLease, ...configuredStable } = configured
    const { messagesBridgeLease: explicitLease, ...explicitStable } = explicit
    expect(explicitStable).toEqual(configuredStable)
    expect(configuredLease).toBeDefined()
    expect(explicitLease).toBeDefined()
    expect(harness.resolveRuntimeTarget).toHaveBeenNthCalledWith(
      1,
      settings.providers[0],
      { kind: 'configured', requestedModel: 'model-a' },
      expect.objectContaining({ id: 'claude-code' })
    )
    expect(harness.resolveRuntimeTarget).toHaveBeenNthCalledWith(
      2,
      settings.providers[0],
      { kind: 'provider-default' },
      expect.objectContaining({ id: 'claude-code' })
    )
    await configuredLease?.release()
    await explicitLease?.release()
  })

  it('late-binds a configured selection but keeps an explicit target fixed', async () => {
    const providerA = makeStoredProvider('provider-a', 'model-a', 'key-a')
    const providerB = makeStoredProvider('provider-b', 'model-b', 'key-b')
    const harness = makeHarness({
      settings: makeSettings({
        providers: [providerA, providerB],
        activeProviderId: providerA.id,
        activeModel: providerA.model,
        agentFrameworkId: 'codex',
        reasoningEffort: 'high'
      })
    })
    const selection = await harness.resolver.captureConfiguredSelection()
    const rotatedProviderA = { ...providerA, keyRef: 'key-a-rotated' }
    harness.setSettings(
      makeSettings({
        providers: [rotatedProviderA, providerB],
        activeProviderId: providerB.id,
        activeModel: 'model-b-current',
        agentFrameworkId: 'claude-code',
        reasoningEffort: 'low'
      })
    )

    const lateBound = await harness.resolver.resolveSelection(selection)
    const fixed = await harness.resolver.resolveExplicitTarget({
      frameworkId: 'codex',
      providerId: providerA.id,
      model: { kind: 'required', id: 'model-a-fixed' },
      reasoningEffort: 'max'
    })

    expect(lateBound).toMatchObject({
      backendId: 'codex:provider-b',
      sessionModel: 'model-b-current',
      sessionEffort: 'low',
      authentication: {
        methodId: 'api-key',
        _meta: { 'api-key': { apiKey: 'openai-bridge-token-0' } }
      }
    })
    expect(fixed).toMatchObject({
      backendId: 'codex:provider-a',
      sessionModel: 'model-a-fixed',
      sessionEffort: 'max',
      authentication: {
        methodId: 'api-key',
        _meta: { 'api-key': { apiKey: 'openai-bridge-token-1' } }
      }
    })
    expect(JSON.stringify(lateBound)).not.toContain('plain:key-b')
    expect(JSON.stringify(fixed)).not.toContain('plain:key-a-rotated')
    expect(harness.resolveRuntimeTarget).toHaveBeenCalledWith(
      providerB,
      { kind: 'configured', requestedModel: 'model-b-current' },
      expect.objectContaining({ id: 'codex' })
    )
    expect(harness.resolveRuntimeTarget).toHaveBeenCalledWith(
      rotatedProviderA,
      { kind: 'required', model: 'model-a-fixed' },
      expect.objectContaining({ id: 'codex' })
    )
  })

  it('fails an unavailable required model before runtime work without mutating settings', async () => {
    const harness = makeHarness({ rejectRequiredModels: new Set(['missing-model']) })
    const before = structuredClone(harness.getSettings())

    await expect(
      harness.resolver.resolveExplicitTarget({
        frameworkId: 'codex',
        providerId: 'provider-a',
        model: { kind: 'required', id: 'missing-model' },
        reasoningEffort: 'high'
      })
    ).rejects.toThrow('required model unavailable: missing-model')

    expect(harness.getSettings()).toEqual(before)
    expect(harness.createResponsesToChatCompletionsBridge).not.toHaveBeenCalled()
    expect(harness.createNativeResponsesProxy).not.toHaveBeenCalled()
    expect(harness.nextGenerationId).not.toHaveBeenCalled()
    expectRuntimeNotStarted(harness.runtime)
  })

  it('ignores the configured framework override for an explicit target', async () => {
    const harness = makeHarness({ frameworkOverride: 'opencode' })

    const backend = await harness.resolver.resolveExplicitTarget({
      frameworkId: 'codex',
      providerId: 'provider-a',
      model: { kind: 'provider-default' },
      reasoningEffort: 'high'
    })

    expect(backend.framework.id).toBe('codex')
    expect(harness.readFrameworkOverride).not.toHaveBeenCalled()
  })
})

describe('AgentBackendResolver runtime delegation', () => {
  it('writes each CodeBuddy Reviewer model and settings directly into its own profile', async () => {
    const harness = makeHarness()
    const roots = [join(tmpdir(), 'review-a'), join(tmpdir(), 'review-b')]
    const resolved = await Promise.all(
      roots.map((root) =>
        harness.resolver.resolveExplicitTarget(
          {
            frameworkId: 'codebuddy',
            providerId: 'provider-a',
            model: { kind: 'provider-default' },
            reasoningEffort: 'default'
          },
          { includeSkillAndConnectorContext: false, codeBuddyReviewerProfile: root }
        )
      )
    )
    try {
      const files = harness.runtime.materializeAgentConfigFiles.mock.calls.flatMap(([batch]) =>
        (batch ?? []).map((file) => file.path)
      )
      expect(files.sort()).toEqual(
        roots.flatMap((root) => [join(root, 'models.json'), join(root, 'settings.json')]).sort()
      )
      resolved.forEach((backend, i) => {
        expect(backend.env.CODEBUDDY_CONFIG_DIR).toBe(roots[i])
        expect(backend.env.CODEBUDDY_DISABLE_PRODUCT_CACHE).toBe('1')
        expect(backend.sessionOptions).toBeUndefined()
      })
    } finally {
      await Promise.all(resolved.map(releaseResolvedAgentBackendLeases))
    }
  })

  it.each([true, false])(
    'uses the desktop probe for OpenCode routing and sharing (supported: %s)',
    async (supported) => {
      const harness = makeHarness({ settings: makeSettings({ agentFrameworkId: 'opencode' }) })
      harness.runtime.supportsOpenCodeDesktop.mockResolvedValue(supported)
      const backend = await harness.resolver.resolveActiveBackend({
        includeSkillAndConnectorContext: false
      })
      try {
        expect(harness.runtime.supportsOpenCodeDesktop).toHaveBeenCalledWith(
          '/runtime/opencode',
          '1.19.4'
        )
        expect(Boolean(backend.opencodeDesktopPlugin)).toBe(supported)
        expect(Boolean(backend.restrictedLaunchKey)).toBe(supported)
        expect(
          backend.opencodeConfigFiles?.some((file) => file.path.includes('desktop-tools-'))
        ).toBe(supported)
        expect(backend.opencodeUsageApi).toBeDefined()
      } finally {
        await releaseResolvedAgentBackendLeases(backend)
      }
    }
  )

  it('isolates concurrent Reviewer files without changing the OpenCode launch fingerprint', async () => {
    const harness = makeHarness()
    harness.runtime.supportsOpenCodeDesktop.mockResolvedValue(true)
    const target = {
      frameworkId: 'opencode',
      providerId: 'provider-a',
      model: { kind: 'provider-default' },
      reasoningEffort: 'default'
    } as const
    const roots = [join(tmpdir(), 'review-a'), join(tmpdir(), 'review-b')]
    const resolved = await Promise.all(
      roots.map((root) =>
        harness.resolver.resolveExplicitTarget(target, {
          includeSkillAndConnectorContext: false,
          opencodeProfile: { root }
        })
      )
    )
    try {
      expect(resolved[0].restrictedLaunchKey).toBeTruthy()
      expect(resolved[0].restrictedLaunchKey).toBe(resolved[1].restrictedLaunchKey)
      resolved.forEach((backend, i) => {
        expect(JSON.parse(backend.env.OPENCODE_CONFIG_CONTENT!).agent).toMatchObject({
          title: { disable: true },
          'open-science-reviewer': { mode: 'primary', permission: { '*': 'deny' } }
        })
        expect(backend.env.XDG_CONFIG_HOME).toBe(join(roots[i], 'opencode', 'config'))
        expect(backend.env.XDG_DATA_HOME).toBe(join(roots[i], 'opencode', 'data'))
        expect(backend.env.OPENCODE_TEST_HOME).toBe(join(roots[i], 'opencode', 'home'))
        expect(backend.opencodeDesktopPlugin).toContain(roots[i])
        expect(backend.opencodeConfigFiles?.length).toBeGreaterThan(0)
        expect(backend.opencodeConfigFiles?.every((file) => file.path.startsWith(roots[i]))).toBe(
          true
        )
      })
      expect(harness.runtime.materializeAgentConfigFiles).toHaveBeenCalledTimes(2)
    } finally {
      await Promise.all(resolved.map(releaseResolvedAgentBackendLeases))
    }
  })

  it.each([
    ['1.18.3', true],
    ['1.19.6', true],
    ['1.19.6', false],
    ['2.0.0', false]
  ] as const)(
    'limits the OpenCode %s native read exception to discovered managed Skill packages (desktop: %s)',
    async (version, desktop) => {
      const storageRoot = join(tmpdir(), 'opencode-skill-read')
      const harness = makeHarness({
        settings: makeSettings({ agentFrameworkId: 'opencode' }),
        storageRoot
      })
      harness.runtime.probeOpencodeVersion.mockResolvedValue(version)
      harness.runtime.supportsOpenCodeDesktop.mockResolvedValue(desktop)
      const storage = join(storageRoot, 'opencode')
      const config = join(storage, 'config', 'opencode')
      const skills = join(config, 'skills')
      const skill = join(skills, 'os-example')
      harness.runtime.prepareAgentSkillDiscovery.mockResolvedValueOnce({
        connectorSkillNames: [],
        allowedNames: ['example'],
        mainAllowedNames: ['example'],
        allowedPaths: [
          join(skill, 'SKILL.md'),
          join(config, 'SKILL.md'),
          join(skills, 'nested', 'dir', 'SKILL.md'),
          join(skills, 'unknown', 'README.md')
        ]
      })
      const backend = await harness.resolver.resolveActiveBackend()
      await releaseResolvedAgentBackendLeases(backend)
      expect(backend.opencodeSkillReads).toEqual(
        desktop ? { protectedRoot: storage, packageRoots: [skill] } : undefined
      )
    }
  )

  it('defers restricted Side chat materialization without suppressing normal OpenCode config', async () => {
    const harness = makeHarness({ settings: makeSettings({ agentFrameworkId: 'opencode' }) })
    harness.runtime.supportsOpenCodeDesktop.mockResolvedValue(true)
    const side = await harness.resolver.resolveActiveBackend({
      includeSkillAndConnectorContext: false,
      opencodeProfile: 'deferred'
    })
    await releaseResolvedAgentBackendLeases(side)
    expect(harness.runtime.materializeAgentConfigFiles).not.toHaveBeenCalled()
    const main = await harness.resolver.resolveActiveBackend()
    await releaseResolvedAgentBackendLeases(main)
    expect(JSON.parse(main.env.OPENCODE_CONFIG_CONTENT!).agent.title).toBeUndefined()
    expect(harness.runtime.materializeAgentConfigFiles).toHaveBeenCalledOnce()
  })

  it('preserves legacy spawn-config error priority by resolving Claude before the provider', async () => {
    const harness = makeHarness({
      settings: makeSettings({ providers: [], activeProviderId: undefined })
    })
    const executableError = new Error('Claude executable is unavailable')
    harness.runtime.resolveClaudeExecutable.mockRejectedValueOnce(executableError)

    await expect(harness.resolver.resolveActiveSpawnConfig()).rejects.toBe(executableError)

    expect(harness.resolveRuntimeTarget).not.toHaveBeenCalled()
  })

  it.each(['opencode', 'codex'] as const)(
    'preserves %s executable error priority over route catalog projection',
    async (frameworkId) => {
      const harness = makeHarness()
      const executableError = new Error(`${frameworkId} executable is unavailable`)
      harness.resolveRuntimeModelCatalog.mockImplementation(() => {
        throw new Error('catalog projection failed')
      })
      if (frameworkId === 'codex') {
        harness.runtime.resolveCodexExecutable.mockRejectedValueOnce(executableError)
      } else {
        harness.runtime.resolveOpencodeExecutable.mockRejectedValueOnce(executableError)
      }

      await expect(
        harness.resolver.resolveExplicitTarget({
          frameworkId,
          providerId: 'provider-a',
          model: { kind: 'provider-default' },
          reasoningEffort: 'high'
        })
      ).rejects.toBe(executableError)
    }
  )

  it('preserves Codex native probe error priority over route catalog projection', async () => {
    const harness = makeHarness()
    const probeError = new Error('Codex native probe failed')
    harness.resolveRuntimeModelCatalog.mockImplementation(() => {
      throw new Error('catalog projection failed')
    })
    harness.runtime.probeCodexNativeVersion.mockRejectedValueOnce(probeError)

    await expect(
      harness.resolver.resolveExplicitTarget({
        frameworkId: 'codex',
        providerId: 'provider-a',
        model: { kind: 'provider-default' },
        reasoningEffort: 'high'
      })
    ).rejects.toBe(probeError)
  })

  it.each([
    { frameworkId: 'claude-code' as const, executableMethod: 'resolveClaudeExecutable' as const },
    { frameworkId: 'opencode' as const, executableMethod: 'resolveOpencodeExecutable' as const },
    { frameworkId: 'codex' as const, executableMethod: 'resolveCodexExecutable' as const }
  ])('delegates $frameworkId preparation through the S5a runtime port', async (testCase) => {
    const harness = makeHarness()

    const backend = await harness.resolver.resolveExplicitTarget(
      {
        frameworkId: testCase.frameworkId,
        providerId: 'provider-a',
        model: { kind: 'provider-default' },
        reasoningEffort: 'high'
      },
      { forcedSkillIds: ['forced-skill'] }
    )

    expect(backend.framework.id).toBe(testCase.frameworkId)
    expect(harness.runtime[testCase.executableMethod]).toHaveBeenCalledTimes(1)
    if (testCase.frameworkId === 'claude-code') {
      expect(harness.runtime.provisionClaudeRuntimeConfig).toHaveBeenCalledWith(
        harness.getSettings(),
        new Set(['forced-skill']),
        {
          availableModels: ['model-a'],
          modelOverrides: { 'model-a': 'model-a' }
        },
        true,
        undefined
      )
      expect(harness.runtime.prepareAgentSkillDiscovery).not.toHaveBeenCalled()
      expect(harness.runtime.materializeAgentConfigFiles).not.toHaveBeenCalled()
    } else {
      expect(harness.runtime.prepareAgentSkillDiscovery).toHaveBeenCalledWith(
        harness.getSettings(),
        expect.any(String),
        new Set(['forced-skill']),
        undefined
      )
      expect(harness.runtime.materializeAgentConfigFiles).toHaveBeenCalledTimes(1)
    }
    expect(harness.runtime.reserveOpenCodeUsagePort).toHaveBeenCalledTimes(
      testCase.frameworkId === 'opencode' ? 1 : 0
    )
    if (testCase.frameworkId === 'opencode') {
      const files = harness.runtime.materializeAgentConfigFiles.mock.calls[0][0]!
      expect(backend.opencodeConfigFiles).toEqual(files)
      expect(backend.opencodeConfigFiles).not.toBe(files)
      const snapshot = backend.opencodeConfigFiles![0].content
      files[0].content = 'a later materialization must not change the admitted snapshot'
      expect(backend.opencodeConfigFiles![0].content).toBe(snapshot)
      expect(backend.opencodeConfigFiles!.some((file) => file.path.includes('plugins'))).toBe(true)
    } else {
      expect(backend.opencodeConfigFiles).toBeUndefined()
    }
    expect(harness.runtime.probeCodexNativeVersion).toHaveBeenCalledTimes(
      testCase.frameworkId === 'codex' ? 1 : 0
    )
  })
})

describe('AgentBackendResolver bridge predicates', () => {
  it.each([
    { name: 'Claude Code', frameworkId: 'claude-code' as const, target: {} },
    { name: 'OpenCode', frameworkId: 'opencode' as const, target: {} },
    {
      name: 'Codex Responses',
      frameworkId: 'codex' as const,
      target: { provider: { apiEndpoints: ['responses'] as const } }
    },
    {
      name: 'Codex bridge',
      frameworkId: 'codex' as const,
      target: {
        needsChatResponsesToChatCompletionsBridge: true,
        provider: { apiEndpoints: ['chat-completions'] as const }
      }
    }
  ])('provides the fixed Personal and Imported Skill paths to $name', async (testCase) => {
    const harness = makeHarness({ targetOverride: () => testCase.target })

    const backend = await harness.resolver.resolveExplicitTarget(
      {
        frameworkId: testCase.frameworkId,
        providerId: 'provider-a',
        model: { kind: 'provider-default' },
        reasoningEffort: 'high'
      },
      { systemPromptAppends: [SKILL_IMPORT_SYSTEM_PROMPT_APPEND] }
    )
    const instructions =
      testCase.frameworkId === 'claude-code'
        ? [SKILL_IMPORT_SYSTEM_PROMPT_APPEND, ...(backend.systemPromptAppends ?? [])].join('\n\n')
        : backend.persistentSystemPrompt

    expect(instructions).toContain(join('/storage', 'skills', 'personal'))
    expect(instructions).toContain(join('/storage', 'skills', 'imported'))
    expect(instructions).toContain('<name>/SKILL.md')
    expect(instructions).toContain('discovered automatically')
    expect(instructions).toContain('do not download, unpack, or copy an external Skill there')
    expect(instructions).toContain('request_skill_import')
    expect(instructions).toContain('when it is available')
    expect(instructions).toContain('Never unpack or copy a Skill into a Skill directory yourself')
    expect(instructions).not.toContain('Do not use names beginning with')
    expect(instructions).not.toContain('copy over bundled Skill names or ids')
    expect(instructions).not.toContain('reuse another user Skill id')
    await backend.messagesBridgeLease?.release()
    await backend.responsesTransportLease?.release()
    await backend.providerTransportLease?.release()
  })

  it.each([
    { name: 'Claude Code', frameworkId: 'claude-code' as const, target: {} },
    { name: 'OpenCode', frameworkId: 'opencode' as const, target: {} },
    {
      name: 'Codex Responses',
      frameworkId: 'codex' as const,
      target: { provider: { apiEndpoints: ['responses'] as const } }
    },
    {
      name: 'Codex bridge',
      frameworkId: 'codex' as const,
      target: {
        needsChatResponsesToChatCompletionsBridge: true,
        provider: { apiEndpoints: ['chat-completions'] as const }
      }
    }
  ])(
    'rematerializes exact enabled Connector Skill names for each $name generation',
    async (testCase) => {
      const harness = makeHarness({
        connectorIds: ['pubmed', 'literature'],
        connectorSkillNames: ['mcp-pubmed', 'mcp-literature', 'mcp-custom-chemistry'],
        targetOverride: () => testCase.target
      })
      const target = {
        frameworkId: testCase.frameworkId,
        providerId: 'provider-a',
        model: { kind: 'provider-default' as const },
        reasoningEffort: 'high' as const
      }

      const previousBackend = await harness.resolver.resolveExplicitTarget(target)
      await previousBackend.messagesBridgeLease?.release()
      await previousBackend.responsesTransportLease?.release()
      await previousBackend.providerTransportLease?.release()

      const backend = await harness.resolver.resolveExplicitTarget(target)
      const instructions =
        testCase.frameworkId === 'claude-code'
          ? backend.systemPromptAppends?.join('\n\n')
          : backend.persistentSystemPrompt

      expect(instructions).toContain('Each Session has its own authorized Skill catalog.')
      expect(instructions).not.toContain('`mcp-custom-chemistry`')
      expect(instructions).toContain('`<open_science_specialist_skill_scope>` block')
      expect(instructions).not.toContain('host.mcp("custom-chemistry"')
      expect(instructions).not.toContain('`mcp-openalex`')
      expect(harness.runtime.provisionClaudeRuntimeConfig).toHaveBeenCalledTimes(
        testCase.frameworkId === 'claude-code' ? 2 : 0
      )
      expect(harness.runtime.prepareAgentSkillDiscovery).toHaveBeenCalledTimes(
        testCase.frameworkId === 'claude-code' ? 0 : 2
      )
      await backend.messagesBridgeLease?.release()
      await backend.responsesTransportLease?.release()
      await backend.providerTransportLease?.release()
    }
  )

  it('opens a saved China conversation through its original account after activating the international account', async () => {
    const providers = Object.values(codeBuddyAccounts).map((identity) => ({
      ...identity,
      type: 'codebuddy-subscription' as const,
      model: 'shared-model',
      apiEndpoints: ['chat-completions' as const]
    }))
    const projection = new ProviderRuntimeProjectionOwner()
    const harness = makeHarness({
      settings: makeSettings({
        providers,
        activeProviderId: codeBuddyAccounts.external.id,
        agentFrameworkId: 'codebuddy'
      })
    })
    harness.resolveRuntimeTarget.mockImplementation((record, selection, framework) =>
      projection.resolveRuntimeTarget(record, selection, framework)
    )
    const backend = await harness.resolver.resolveExplicitTarget({
      frameworkId: 'codebuddy',
      providerId: codeBuddyAccounts.internal.id,
      model: { kind: 'required', id: 'shared-model' },
      reasoningEffort: 'default'
    })
    expect(backend).toMatchObject({
      providerId: codeBuddyAccounts.internal.id,
      backendId: 'codebuddy:' + codeBuddyAccounts.internal.id,
      modelRoute: 'codebuddy-subscription',
      sessionModelRequired: true,
      env: { CODEBUDDY_INTERNET_ENVIRONMENT: 'internal' }
    })
    expect(harness.runtime.resolveCodeBuddyExecutable).toHaveBeenCalledWith(undefined, 'internal')
    expect(backend.env).not.toHaveProperty('CODEBUDDY_BASE_URL')
    const root = join(tmpdir(), 'review-internal')
    const reviewer = await harness.resolver.resolveExplicitTarget(
      {
        frameworkId: 'codebuddy',
        providerId: codeBuddyAccounts.internal.id,
        model: { kind: 'required', id: 'shared-model' },
        reasoningEffort: 'default'
      },
      { includeSkillAndConnectorContext: false, codeBuddyReviewerProfile: root }
    )
    expect(reviewer.env).toMatchObject({
      HOME: backend.env.HOME,
      USERPROFILE: backend.env.USERPROFILE,
      CODEBUDDY_INTERNET_ENVIRONMENT: 'internal',
      CODEBUDDY_CONFIG_DIR: root
    })
    expect(reviewer.env).not.toHaveProperty('CODEBUDDY_API_KEY')
    expect(
      harness.runtime.materializeAgentConfigFiles.mock.calls.at(-1)?.[0]?.map((file) => file.path)
    ).toEqual([join(root, 'settings.json')])
  })

  it('provisions an isolated Connector Skill runtime for CodeBuddy', async () => {
    const harness = makeHarness({ connectorIds: ['pubmed'] })

    const backend = await harness.resolver.resolveExplicitTarget({
      frameworkId: 'codebuddy',
      providerId: 'provider-a',
      model: { kind: 'provider-default' },
      reasoningEffort: 'high'
    })

    expect(harness.runtime.resolveCodeBuddyExecutable).toHaveBeenCalledWith(undefined, undefined)
    expect(harness.runtime.prepareAgentSkillDiscovery).toHaveBeenCalledWith(
      expect.any(Object),
      join('/storage', 'codebuddy', 'skill-runtime', '.claude'),
      new Set(),
      undefined,
      { directoryLayout: 'agent-facing' }
    )
    expect(backend.sessionOptions).toEqual({
      [OPEN_SCIENCE_SKILL_RUNTIME_SESSION_OPTION]: {
        command: process.execPath,
        entryPath: '/app/main.js',
        root: join('/storage', 'codebuddy', 'skill-runtime'),
        mainAllowedNames: ['mcp-pubmed']
      }
    })
    expect(backend.persistentSystemPrompt).toContain(
      'Each Session has its own authorized Skill catalog.'
    )
    expect(backend.persistentSystemPrompt).not.toContain('search_articles')
    expect(backend.env).toMatchObject({
      CODEBUDDY_API_KEY: 'openai-bridge-token-0',
      CODEBUDDY_BASE_URL: 'http://127.0.0.1:42000/v1',
      OPEN_SCIENCE_CODEBUDDY_CHAT_COMPLETIONS_URL: 'http://127.0.0.1:42000/v1/chat/completions'
    })
    expect(harness.createProtocolForwardingBridge).toHaveBeenCalledWith(
      [
        expect.objectContaining({
          wire: 'chat-completions',
          endpoint: 'https://gateway.example/v1/chat/completions',
          key: 'plain:provider-a-key-ref',
          model: 'model-a',
          adaptRequest: expect.any(Function)
        })
      ],
      expect.any(String)
    )
    await backend.providerTransportLease?.release()
    expect(harness.protocolForwardingBridges[0]?.close).toHaveBeenCalledOnce()
  })

  it('keeps the isolated CodeBuddy Skill runtime available without enabled Connectors', async () => {
    const harness = makeHarness({ connectorIds: [] })

    const backend = await harness.resolver.resolveExplicitTarget({
      frameworkId: 'codebuddy',
      providerId: 'provider-a',
      model: { kind: 'provider-default' },
      reasoningEffort: 'high'
    })

    expect(harness.runtime.prepareAgentSkillDiscovery).toHaveBeenCalledWith(
      expect.any(Object),
      join('/storage', 'codebuddy', 'skill-runtime', '.claude'),
      new Set(),
      undefined,
      { directoryLayout: 'agent-facing' }
    )
    expect(backend.sessionOptions).toHaveProperty(
      OPEN_SCIENCE_SKILL_RUNTIME_SESSION_OPTION,
      expect.objectContaining({ root: join('/storage', 'codebuddy', 'skill-runtime') })
    )
    expect(backend.persistentSystemPrompt).not.toContain('Available Connector Skills:')
    await backend.providerTransportLease?.release()
  })

  it.each([
    { name: 'OpenCode', frameworkId: 'opencode' as const, target: {} },
    {
      name: 'Codex Responses',
      frameworkId: 'codex' as const,
      target: { provider: { apiEndpoints: ['responses'] as const } }
    },
    {
      name: 'Codex bridge',
      frameworkId: 'codex' as const,
      target: {
        needsChatResponsesToChatCompletionsBridge: true,
        provider: { apiEndpoints: ['chat-completions'] as const }
      }
    }
  ])(
    'does not advertise a custom Skill whose doc failed to materialize for $name',
    async (testCase) => {
      const harness = makeHarness({
        connectorSkillNames: ['mcp-pubmed', 'mcp-xt'],
        materializedConnectorSkillNames: ['mcp-pubmed'],
        targetOverride: () => testCase.target
      })

      const backend = await harness.resolver.resolveExplicitTarget({
        frameworkId: testCase.frameworkId,
        providerId: 'provider-a',
        model: { kind: 'provider-default' },
        reasoningEffort: 'high'
      })

      expect(backend.persistentSystemPrompt).toContain(
        'Each Session has its own authorized Skill catalog.'
      )
      expect(backend.persistentSystemPrompt).not.toContain('`mcp-xt`')
      const advertised =
        backend.framework.id === 'opencode'
          ? JSON.parse(backend.env.OPENCODE_CONFIG_CONTENT).permission.skill
          : (
              backend.sessionOptions?.[OPEN_SCIENCE_SKILL_RUNTIME_SESSION_OPTION] as {
                mainAllowedNames: string[]
              }
            ).mainAllowedNames
      expect(JSON.stringify(advertised)).toContain('mcp-pubmed')
      expect(JSON.stringify(advertised)).not.toContain('mcp-xt')
      await backend.messagesBridgeLease?.release()
      await backend.responsesTransportLease?.release()
      await backend.providerTransportLease?.release()
    }
  )

  it.each([
    { name: 'direct Responses', chat: false, native: false, apiEndpoints: ['responses'] as const },
    { name: 'Chat bridge', chat: true, native: false, apiEndpoints: ['chat-completions'] as const },
    {
      name: 'Responses compatibility',
      chat: false,
      native: true,
      apiEndpoints: ['responses'] as const
    }
  ])(
    'persists ordered application, Skill, and Connector guidance for Codex $name',
    async (testCase) => {
      const harness = makeHarness({
        connectorIds: ['pubmed'],
        targetOverride: () => ({
          needsChatResponsesToChatCompletionsBridge: testCase.chat,
          needsNativeResponsesCompatibility: testCase.native,
          provider: { apiEndpoints: [...testCase.apiEndpoints] }
        })
      })

      const applicationGuidance = 'Stable Open-Science app guidance.'
      const backend = await harness.resolver.resolveExplicitTarget(
        {
          frameworkId: 'codex',
          providerId: 'provider-a',
          model: { kind: 'provider-default' },
          reasoningEffort: 'high'
        },
        { systemPromptAppends: [applicationGuidance] }
      )
      const developerInstructions = JSON.parse(backend.env.CODEX_CONFIG ?? '{}')
        .developer_instructions as string | undefined

      expect(developerInstructions).toBeDefined()
      const userSkillIndex = developerInstructions?.indexOf('<open_science_user_skill_directories>')
      const connectorIndex = developerInstructions?.indexOf(
        '# Open-Science data connector conventions'
      )
      expect(developerInstructions?.indexOf(applicationGuidance)).toBeGreaterThanOrEqual(0)
      expect(userSkillIndex).toBeGreaterThan(
        developerInstructions?.indexOf(applicationGuidance) ?? -1
      )
      expect(connectorIndex).toBeGreaterThan(userSkillIndex ?? -1)
      expect(developerInstructions).toContain(
        'Load the matching `mcp-*` skill before the first `host.mcp` call'
      )
      expect(developerInstructions).toContain('Never guess a connector server or method name')
      expect(developerInstructions).not.toContain('search_articles')
      expect(backend.persistentSystemPrompt).toBe(developerInstructions)
      expect(backend.sessionOptions).toMatchObject({
        [OPEN_SCIENCE_SKILL_RUNTIME_SESSION_OPTION]: {
          root: join('/storage', 'codex'),
          skillsDirectory: join('/storage', 'codex', 'skills'),
          command: process.execPath,
          entryPath: '/app/main.js'
        }
      })
      expect(backend.systemPromptAppends).toBeUndefined()
      await backend.responsesTransportLease?.release()
    }
  )

  it.each([
    { name: 'direct', chat: false, native: false, responseCalls: 0, nativeCalls: 0 },
    {
      name: 'Chat Completions bridge',
      chat: true,
      native: false,
      responseCalls: 1,
      nativeCalls: 0
    },
    {
      name: 'native Responses compatibility',
      chat: false,
      native: true,
      responseCalls: 0,
      nativeCalls: 1
    }
  ])('honors the provider-owned $name predicate', async (testCase) => {
    const harness = makeHarness({
      targetOverride: () => ({
        needsChatResponsesToChatCompletionsBridge: testCase.chat,
        needsNativeResponsesCompatibility: testCase.native
      })
    })

    const backend = await harness.resolver.resolveExplicitTarget({
      frameworkId: 'codex',
      providerId: 'provider-a',
      model: { kind: 'provider-default' },
      reasoningEffort: 'high'
    })

    expect(harness.createResponsesToChatCompletionsBridge).toHaveBeenCalledTimes(
      testCase.responseCalls
    )
    expect(harness.createNativeResponsesProxy).toHaveBeenCalledTimes(testCase.nativeCalls)
    expect(backend.responsesTransportLease === undefined).toBe(
      testCase.responseCalls + testCase.nativeCalls === 0
    )
    await backend.responsesTransportLease?.release()
  })

  it('bypasses loopback without disabling inherited proxies for native Responses compatibility', async () => {
    vi.stubEnv('HTTPS_PROXY', 'http://proxy.example.test:3128')
    vi.stubEnv('NO_PROXY', 'metadata.example.test,existing.internal')
    try {
      const harness = makeHarness({
        targetOverride: () => ({ needsNativeResponsesCompatibility: true })
      })

      const backend = await harness.resolver.resolveExplicitTarget({
        frameworkId: 'codex',
        providerId: 'provider-a',
        model: { kind: 'provider-default' },
        reasoningEffort: 'high'
      })

      expect(backend.proxyEnvironmentMode).toBeUndefined()
      expect(backend.env).not.toHaveProperty('HTTPS_PROXY')
      const loopbackBypass = ['localhost', '127.0.0.1', '127.0.0.0/8', '::1', '[::1]']
      expect(backend.env.NO_PROXY?.split(',')).toEqual(
        expect.arrayContaining(['metadata.example.test', 'existing.internal', ...loopbackBypass])
      )
      expect(backend.env.no_proxy?.split(',')).toEqual(
        expect.arrayContaining(['metadata.example.test', 'existing.internal', ...loopbackBypass])
      )
      await backend.responsesTransportLease?.release()
    } finally {
      vi.unstubAllEnvs()
    }
  })
})

describe('AgentBackendResolver bridge generations', () => {
  it('creates unique generations and releases each lease idempotently', async () => {
    let generation = 0
    const harness = makeHarness({
      targetOverride: () => ({ needsChatResponsesToChatCompletionsBridge: true }),
      nextGenerationId: () => `generation-${++generation}`
    })
    const target = {
      frameworkId: 'codex' as const,
      providerId: 'provider-a',
      model: { kind: 'provider-default' as const },
      reasoningEffort: 'high' as const
    }

    const first = await harness.resolver.resolveExplicitTarget(target)
    const second = await harness.resolver.resolveExplicitTarget(target)
    first.responsesTransportLease?.setReasoningEffort?.('low')
    second.responsesTransportLease?.setReasoningEffort?.('max')
    first.responsesTransportLease?.registerReviewerSession('first-reviewer')
    second.responsesTransportLease?.registerReviewerSession('second-reviewer')
    await first.responsesTransportLease?.release()
    await first.responsesTransportLease?.release()
    await second.responsesTransportLease?.release()

    expect(harness.nextGenerationId).toHaveBeenCalledTimes(2)
    expect(harness.nextGenerationId).toHaveNthReturnedWith(1, 'generation-1')
    expect(harness.nextGenerationId).toHaveNthReturnedWith(2, 'generation-2')
    expect(harness.createResponsesToChatCompletionsBridge).toHaveBeenCalledTimes(2)
    expect(harness.responsesToChatCompletionsBridges).toHaveLength(2)
    expect(harness.responsesToChatCompletionsBridges[0]?.close).toHaveBeenCalledTimes(1)
    expect(harness.responsesToChatCompletionsBridges[1]?.close).toHaveBeenCalledTimes(1)
    expect(harness.responsesToChatCompletionsBridges[0]?.setReasoningEffort).toHaveBeenCalledWith(
      'low'
    )
    expect(
      harness.responsesToChatCompletionsBridges[0]?.setReasoningEffort
    ).not.toHaveBeenCalledWith('max')
    expect(harness.responsesToChatCompletionsBridges[1]?.setReasoningEffort).toHaveBeenCalledWith(
      'max'
    )
    expect(
      harness.responsesToChatCompletionsBridges[1]?.setReasoningEffort
    ).not.toHaveBeenCalledWith('low')
    expect(
      harness.responsesToChatCompletionsBridges[0]?.registerReviewerSession
    ).toHaveBeenCalledWith('first-reviewer')
    expect(
      harness.responsesToChatCompletionsBridges[0]?.registerReviewerSession
    ).toHaveBeenCalledTimes(1)
    expect(
      harness.responsesToChatCompletionsBridges[0]?.registerReviewerSession
    ).not.toHaveBeenCalledWith('second-reviewer')
    expect(
      harness.responsesToChatCompletionsBridges[1]?.registerReviewerSession
    ).toHaveBeenCalledWith('second-reviewer')
    expect(
      harness.responsesToChatCompletionsBridges[1]?.registerReviewerSession
    ).toHaveBeenCalledTimes(1)
    expect(
      harness.responsesToChatCompletionsBridges[1]?.registerReviewerSession
    ).not.toHaveBeenCalledWith('first-reviewer')
  })
})

describe('AgentBackendResolver bridge cleanup', () => {
  it.each(['chat', 'native'] as const)(
    'closes a half-started %s resource and preserves the start error',
    async (protocol) => {
      const startError = new Error(`${protocol} start failed`)
      const closeError = new Error(`${protocol} close failed`)
      const resource =
        protocol === 'chat'
          ? makeResponsesToChatCompletionsBridgeDouble({ startError, closeError })
          : makeNativeResponsesProxyDouble({ startError, closeError })
      const harness = makeHarness({
        targetOverride: () => ({
          needsChatResponsesToChatCompletionsBridge: protocol === 'chat',
          needsNativeResponsesCompatibility: protocol === 'native'
        }),
        ...(protocol === 'chat'
          ? {
              responsesToChatCompletionsBridgeBuilder: () =>
                resource as ResponsesToChatCompletionsBridgeDouble
            }
          : { nativeResponsesProxyBuilder: () => resource as NativeResponsesProxyDouble })
      })

      await expect(
        harness.resolver.resolveExplicitTarget({
          frameworkId: 'codex',
          providerId: 'provider-a',
          model: { kind: 'provider-default' },
          reasoningEffort: 'high'
        })
      ).rejects.toBe(startError)

      expect(resource.close).toHaveBeenCalledTimes(1)
      expect(harness.runtime.materializeAgentConfigFiles).not.toHaveBeenCalled()
    }
  )

  it.each(['chat', 'native'] as const)(
    'releases a started %s resource when later backend preparation fails',
    async (protocol) => {
      const preparationError = new Error(`${protocol} preparation failed`)
      const resource =
        protocol === 'chat'
          ? makeResponsesToChatCompletionsBridgeDouble()
          : makeNativeResponsesProxyDouble()
      const harness = makeHarness({
        targetOverride: () => ({
          needsChatResponsesToChatCompletionsBridge: protocol === 'chat',
          needsNativeResponsesCompatibility: protocol === 'native'
        }),
        ...(protocol === 'chat'
          ? {
              responsesToChatCompletionsBridgeBuilder: () =>
                resource as ResponsesToChatCompletionsBridgeDouble
            }
          : { nativeResponsesProxyBuilder: () => resource as NativeResponsesProxyDouble })
      })
      harness.runtime.materializeAgentConfigFiles.mockRejectedValueOnce(preparationError)

      await expect(
        harness.resolver.resolveExplicitTarget({
          frameworkId: 'codex',
          providerId: 'provider-a',
          model: { kind: 'provider-default' },
          reasoningEffort: 'high'
        })
      ).rejects.toBe(preparationError)

      expect(resource.start).toHaveBeenCalledTimes(1)
      expect(resource.close).toHaveBeenCalledTimes(1)
    }
  )

  it.each(['chat', 'native'] as const)(
    'preserves the existing %s cleanup rejection priority after preparation fails',
    async (protocol) => {
      const preparationError = new Error(`${protocol} preparation failed`)
      const closeError = new Error(`${protocol} close failed`)
      const resource =
        protocol === 'chat'
          ? makeResponsesToChatCompletionsBridgeDouble({ closeError })
          : makeNativeResponsesProxyDouble({ closeError })
      const harness = makeHarness({
        targetOverride: () => ({
          needsChatResponsesToChatCompletionsBridge: protocol === 'chat',
          needsNativeResponsesCompatibility: protocol === 'native'
        }),
        ...(protocol === 'chat'
          ? {
              responsesToChatCompletionsBridgeBuilder: () =>
                resource as ResponsesToChatCompletionsBridgeDouble
            }
          : { nativeResponsesProxyBuilder: () => resource as NativeResponsesProxyDouble })
      })
      harness.runtime.materializeAgentConfigFiles.mockRejectedValueOnce(preparationError)

      await expect(
        harness.resolver.resolveExplicitTarget({
          frameworkId: 'codex',
          providerId: 'provider-a',
          model: { kind: 'provider-default' },
          reasoningEffort: 'high'
        })
      ).rejects.toBe(closeError)

      expect(resource.close).toHaveBeenCalledTimes(1)
    }
  )
})

describe('direct provider resolution', () => {
  it.each(['claude-code', 'opencode', 'codex', 'codebuddy'] as const)(
    'resolves the pinned provider without starting the %s framework or a bridge',
    async (frameworkId) => {
      const harness = makeHarness()
      const result = await harness.resolver.resolveExplicitDirectProvider({
        frameworkId,
        providerId: 'provider-a',
        model: { kind: 'required', id: 'model-a' },
        reasoningEffort: 'default'
      })
      expect(result).toMatchObject({ providerId: 'provider-a', provider: { model: 'model-a' } })
      expect(harness.createResponsesToChatCompletionsBridge).not.toHaveBeenCalled()
      expect(harness.createMessagesBridge).not.toHaveBeenCalled()
      expect(harness.createProtocolForwardingBridge).not.toHaveBeenCalled()
      expect(harness.createNativeResponsesProxy).not.toHaveBeenCalled()
      expect(harness.runtime.resolveClaudeExecutable).not.toHaveBeenCalled()
      expect(harness.runtime.resolveCodexExecutable).not.toHaveBeenCalled()
      expect(harness.runtime.resolveOpencodeExecutable).not.toHaveBeenCalled()
      expect(harness.runtime.resolveCodeBuddyExecutable).not.toHaveBeenCalled()
    }
  )
})

it.each([undefined, 'unsupported', 'none-high'] as const)(
  'direct providers retain explicit thinking capabilities without guessing an unconfigured gateway (%s)',
  async (reasoningEffortPreset) => {
    const provider: StoredProvider = {
      id: 'provider-a',
      type: 'custom',
      name: 'Gateway',
      model: 'model-a',
      baseUrl: 'https://api.example',
      apiEndpoints: ['chat-completions'],
      reasoningEffortPreset
    }
    const profile =
      reasoningEffortPreset === 'none-high'
        ? { supported: true as const, slots: ['none', 'high', 'high', 'high', 'high'] as const }
        : { supported: false as const }
    const harness = makeHarness({
      settings: makeSettings({ providers: [provider] }),
      targetOverride: () => ({ reasoningEffortProfile: profile })
    })
    const result = await harness.resolver.resolveExplicitDirectProvider({
      frameworkId: 'claude-code',
      providerId: 'provider-a',
      model: { kind: 'required', id: 'model-a' },
      reasoningEffort: 'high'
    })
    expect(result.reasoningEffortProfile).toEqual(profile)
    expectRuntimeNotStarted(harness.runtime)
  }
)

describe('independent built-in harness route', () => {
  it('acquires a host bridge without launching or configuring another framework', async () => {
    const h = makeHarness({
      settings: makeSettings({ agentFrameworkId: 'open-science-agent' }),
      targetOverride: () => ({ configRevision: 1 })
    })
    const backend = await h.resolver.resolveActiveBackend()
    expect(backend.framework.id).toBe('open-science-agent')
    expect(backend.modelRoute).toBe('open-science-agent')
    expect(backend.authentication?._meta?.['open-science-agent']).toMatchObject({
      model: 'model-a',
      modelIdentity: JSON.stringify(['open-science-agent', 'provider-a', 1, 'model-a']),
      compactionParameters: { reasoning: { effort: 'low' } }
    })
    expect(JSON.stringify(backend.env)).not.toContain('plain:')
    expect(backend.providerTransportLease?.setTarget('other')).toBe(false)
    expect(h.runtime.prepareAgentSkillDiscovery).toHaveBeenCalledWith(
      h.getSettings(),
      join('/storage', 'open-science-agent', 'skill-runtime'),
      new Set(),
      undefined
    )
    expect(backend.sessionOptions?.[OPEN_SCIENCE_SKILL_RUNTIME_SESSION_OPTION]).toMatchObject({
      root: join('/storage', 'open-science-agent', 'skill-runtime'),
      skillsDirectory: join('/storage', 'open-science-agent', 'skill-runtime', 'skills')
    })
    vi.mocked(h.runtime.prepareAgentSkillDiscovery).mockClear()
    expectRuntimeNotStarted(h.runtime)
    await backend.providerTransportLease?.release()
    expect(h.protocolForwardingBridges[0].close).toHaveBeenCalledOnce()
  })

  it('launches the bundled Agent from its own entry while Skills keep the backend entry', async () => {
    const backendEntry = join('/app', 'out', 'backend', 'index.cjs')
    const h = makeHarness({
      settings: makeSettings({ agentFrameworkId: 'open-science-agent' }),
      skillRuntimeMcpEntryPath: backendEntry,
      targetOverride: () => ({ configRevision: 1 })
    })
    const backend = await h.resolver.resolveActiveBackend()
    expect(backend.executablePath).toBe(join('/app', 'out', 'backend', 'internal-agent.cjs'))
    expect(backend.sessionOptions?.[OPEN_SCIENCE_SKILL_RUNTIME_SESSION_OPTION]).toMatchObject({
      entryPath: backendEntry
    })
    await backend.providerTransportLease?.release()
  })
})
